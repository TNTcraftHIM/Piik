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
- [Page opens but keeps reconnecting](#if-the-page-opens-but-wont-connect)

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

If you can already watch in the browser, you don’t need to install Piik App.

If chat works but video or voice won’t connect, start with these checks.

1. **Check the message on screen.** If it gives a specific reason, follow the suggested step. For video, ask the sharer to check their preview in the viewer list below the picture. If the preview is black, the sharer can select the window or screen again.
2. **If you can both use Piik App**, [connect it to the same channel](./getting-started.md#use-app-with-an-existing-channel) on each device. This gives Piik more ways to connect directly. If you need to [download the App](https://piik.tv/#download), choose [the same major version as the channel](./getting-started.md#version-compatibility-and-upgrades).
   - On 3.1 channel pages, use **Connect App** at the top.
   - On 3.2 and later, each of you can open **More options → Report a problem → Connection check**, select **Check** and look for **Connected** under **App**.

If either of you can’t install the App or you’ve both tried it, keep the same invitation. Switching between Cloudflare Tunnel and Piik Tunnel won’t turn on media forwarding.

**If you’re watching**, try the following in order.

- If you see **Reconnect video**, select it once. Check whether the picture returns and note the messages before and after.
- If the picture is still stuck, [export a diagnostic report](#reporting-a-problem) with **Redact** on.
- If the same invitation worked on Wi-Fi but video stopped on mobile data, mention that result and the time you switched when reporting the issue. You can skip the network comparison below.
- If you haven’t compared yet, ask the sharer to stay on their current network. Open the same invitation in another supported browser or on another network that can reach it. Change one thing at a time. Keep the VPN or virtual LAN connected if the invitation uses it.

**If you’re sharing**, check how many friends are affected.

- If only one friend can’t see the picture, ask them to try the steps above.
- If no one can watch after the checks above, a [virtual LAN](./network.md#optional-a-virtual-lan) is an option for hosting a local channel. Friends join that channel with a new invitation.

If it still won’t connect, [report the problem](#reporting-a-problem). If possible, include reports from the viewer and the sharer taken at the same time.

<details>
<summary>Channel administrators and room owners</summary>

On a self-hosted Piik Server, ask the channel administrator to [check forwarding for video or voice](./network.md#campus-networks-and-strict-nat). The public demo and Piik App’s local channel don’t offer Piik Server forwarding.

</details>

### If the picture blurs, freezes or stops

**If you’re watching**, pause other downloads or streams on the same network. Wait a few seconds and check whether the picture clears up and motion looks smooth again.

- **Brief stalls.** Open **Playback settings → Playback & connection settings**. If available, try **Increase playback buffering**. This affects all incoming shared screens on this page and adds delay for you and anyone you forward to.
- **Sound and picture are out of sync.** If **Increase playback buffering** is on, turn it off. Ask the sharer to repeat the same action and check whether the sound matches the action.
- If the problem continues, try another network that can reach the room.

**If you’re sharing**, change one setting at a time and ask a friend to compare the same content. Open [Share settings](./sharing.md#change-share-settings) and expand **Video → Fine-tune video**.

- **Blurry text.** Zoom in on the text in the original app. If the network has recovered, pause scrolling and check whether the text clears up. If **Video preference** is available, try **Clarity**. Switch back to **Balanced** if motion becomes choppy.
- **Frequent stalls.** Lower **FPS limit**. If the pauses continue, lower **Resolution limit**. Close other programs that are putting the computer under load. If only one source is affected, try another way to share it. If you manually selected a video codec for an App window or screen share, try another **Encoding method** if available.

If the problem continues, [report it](#reporting-a-problem). If you’re watching a shared screen, first select the signal bars below the picture or open **Playback settings → Connection details** while it’s happening. Send the report from the same page to include the route type if Piik has confirmed it.

<details>
<summary>How to read connection and playback details</summary>

- **My connection** shows the confirmed path from the sharer, directly or through another member or the server. Check **Packet loss** and **Round-trip latency**. This latency covers only the hop to the next device and back. Expand **Detailed metrics** for bitrate and jitter when available. If **Local display hop** appears, compare it with the network receive data.
- **Video buffer** and **Audio buffer** show the average wait at the receiver during the sample. **A/V playout delta** is the browser’s estimate of the gap between sound and picture. Positive values mean audio leads. Both can be delayed by the same amount and still be in sync.
- To see which devices carry the picture, open the channel menu at the top left and select **Connection details → Room network**. Under **View**, select the shared screen. For **Watch together**, connection details show the video source and forwarding status.

</details>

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
  landscape, or open **Playback settings** on the playback bar and set
  **Video fit** to **Fill** or **Stretch**. Exit the browser's native video player to use Piik's video-fit
  controls. See [viewing controls](./getting-started.md#join-a-friends-room).
- **Sharing stops after sleep or suspension:** wake the device and return to the
  sharing tab. Start sharing again if needed; browser and OS suspension can
  interrupt capture or playback.

## Sound and microphone

[Source sound](#if-the-picture-has-no-sound) · [Room voice](#if-you-cant-hear-someone-speaking) ·
[Echo / unwanted sound](#if-you-hear-an-echo-or-another-app) · [Microphone / control permissions](#if-you-cant-use-your-microphone-or-remote-control)

Start by splitting what you hear:

- **Can’t hear friends talking** → [Room voice](#if-you-cant-hear-someone-speaking)
- **Can hear friends, but no game or video sound** → [Source sound](#if-the-picture-has-no-sound)
- **Hear your own echo or another app** → [Echo / unwanted sound](#if-you-hear-an-echo-or-another-app)
- **Microphone disabled or blocked** → [Microphone / control permissions](#if-you-cant-use-your-microphone-or-remote-control)

### If the picture has no sound

- **If you’re watching:** unmute the picture on its playback bar, turn up its volume, and check your device volume; confirm whether sound returns before asking the sharer to change capture.
- **If you’re sharing:** open share settings or re-select the source and turn on the matching sound switch (**Share this application’s sound** for an App window, **Share device audio** for a full-screen share, or the audio toggle in the browser picker for a browser source), then ask a friend whether sound is back.

<details>
<summary>Using a camera or virtual mixer?</summary>

- If you share a camera, see [how to add an audio input](./sharing.md#share-a-camera-or-virtual-audio-input).
- If a virtual mixer is involved, check that it sends the intended audio to the selected device.
- If the problem continues, [report it](#reporting-a-problem).

</details>

### If you can’t hear someone speaking

- **If you can’t hear a friend:**
  1. Check that both of you selected **Join voice** in the same room.
  2. Check that **Listen to voice** is on, and that **Listen to this person** is on in your friend’s row under **People**.
  3. Open **Personal settings → Audio & voice** (or **Voice settings** in the voice controls), check **Playback device**, and ask your friend to speak to confirm.
- **If friends can’t hear you:**
  1. Turn on your microphone in the room voice controls (allow the browser prompt if asked).
  2. Open **Personal settings → Audio & voice** (or **Voice settings**), select your **Input device**, and confirm the speaking indicator lights up when you talk.

<details>
<summary>More checks: crackle in full-screen games or voice still won’t connect</summary>

- If **Enhanced** noise reduction crackles or sounds robotic while playing a full-screen game, keep the browser window unminimized; if it continues, choose **Standard**.
- If voice still won’t connect, see the [network guide](./network.md) or [report the problem](#reporting-a-problem).

</details>

### If you hear an echo or another app

Keep room voice on and isolate the source in two steps:

1. Ask the viewer to turn just that stream’s playback volume to zero and speak. If the echo stops, turn the volume back up and continue to step 2. If it persists, expand the details below to check microphones and monitoring.
2. Have the sharer temporarily turn off the source audio (**Share device audio** for a full-screen share). If the echo stops while the sharer can still hear the viewer, the share is capturing room voices.

To keep both game audio and the call: select the game under **Windows** in the Windows App; for a full-screen share, use **Exclude application audio** and pick the call window. In a desktop browser, share the game tab with tab audio and keep the call in a separate tab. [Sharing sound settings](./sharing.md#exclude-a-voice-app-from-screen-audio)

<details>
<summary>Phones, virtual mixers and more detail</summary>

- On a phone, first turn off the **share microphone** and keep room voice on so the microphone isn’t sent through both the stream and the call. If turning off source audio removes the echo, share only the picture; use another device for the call when you also need content sound.
- Headphones reduce speaker pickup by a microphone, but cannot stop system recording from capturing the call directly.
- If muting source sound leaves the echo audible, turn off the sharer’s **share microphone**, then have anyone using speakers switch to headphones. Check a virtual mixer’s playback and monitoring outputs if one is in use.

</details>

### If you can’t use your microphone or remote control

1. Open the complete HTTPS invitation generated by the current App.
   Browsers allow screen, microphone and camera capture and the remote-control
   APIs only on an HTTPS or `localhost` page (a secure context). A plain HTTP LAN
   page can still play video, chat and listen to voice. Changing only the
   URL scheme does not enable HTTPS; `localhost` means the current device.
2. For a microphone or camera, make sure the device is connected and no other app is using it, review the browser permissions for this address and the system permissions, and check the selected input.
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

- If Windows screen capture is unavailable or the list won’t load, select **Refresh sharing sources**.
- If capture still fails, choose **Browser → Share a screen**. If this option is unavailable, join the same room in a desktop browser and try it there. Choose a source and confirm in the browser’s dialog.
- If a window is missing, open it and check your screen recording permissions. If the problem persists, [report the problem](#reporting-a-problem).

### If sharing doesn’t start after you choose a source

- Allow screen recording if your system asks.
- If Windows can’t capture the new source, your original share continues. [Refresh the list or try the browser](#if-piik-app-doesnt-list-a-window-or-screen).
- If the Android encoder fails to start after you change resolution or frame rate, open **Start sharing → More options**, select **Light** (720p at 30 fps) and set **Video codec** to **Auto**. Try sharing again. You can change these settings without clearing App data.
- Choose the window again, or try sharing the screen it’s on.
- If a game goes black in fullscreen, try its borderless window mode.
- If only a protected video is black, try sharing an ordinary window to check whether capture is working.

If sharing still won’t start, [report the problem](#reporting-a-problem) and include the exact message shown.

### If H264 sharing fails on Windows

1. **Compare codecs on the same source.** In **Share settings → Video → Fine-tune video**, change the
   video codec from **H.264** to **Auto** or **VP8**, then start sharing again.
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

If the Piik App window asks you to update your browser, try **Open in browser** on the error page.
If the channel opens but menus don’t work properly, try **More options → Open in browser** at the top right.
Keep Piik running.

- From the launcher, the browser opens the local launcher. From an external channel, it opens the current channel address and leaves the App window open. Rejoin the room in your browser. If the invitation is missing or no longer works, ask for a new one.
- Older Apps may only offer this on the launcher. If the option is missing, open the channel address or invitation directly in your browser.
- On Windows, **Switch to browser mode** in the system tray ends calls and shares in the App window. If a terminal says WebView2 is unavailable, press **O** to open the launcher in your browser.

**To use the App window again**, update its web component and reopen Piik.

- **Windows** — Fully quit Piik and reopen it to pick up automatic updates. If the runtime is missing, run the **Evergreen Bootstrapper** from [Microsoft’s WebView2 download page](https://developer.microsoft.com/microsoft-edge/webview2/).
- **Android** — In Google Play, open [Android System WebView](https://play.google.com/store/apps/details?id=com.google.android.webview) and tap **Update** if available. If your device uses a different store, check its app and system updates.

In a regular browser, update the browser itself. On iPhone or iPad, update iOS or iPadOS and reopen the invitation in Safari. Piik needs [native popovers](https://developer.mozilla.org/en-US/docs/Web/API/HTMLElement/showPopover). If the prompt persists, try another current browser or device.

If both window and screen capture fail, open the channel in a browser and choose **Browser** as the share source.
On Android, select **Confirm in App** if the system capture prompt does not open.

1. Read the reason on the launch page and in the terminal. If the App is still
   running, copy its displayed address into your browser.
2. If Local mode lists several addresses, choose the adapter and IP that friends
   can reach. See [Local invitation checks](#if-a-local-invitation-wont-open).
3. If startup still fails, save the complete error and download the diagnostic report
   from **More options → Report a problem** on the local launcher.

In Piik App on Windows or Android, open the channel menu at the top left
and choose **Return to launcher**. On a phone, open the room list first.
While connecting, choose **Return to launcher** on the page.
Leaving ends voice, sharing and viewing on the current page. Rooms hosted by App stay online.

If App opens an expired temporary address, return to the launcher. In **App settings → On startup**, choose **Launcher** (the default) to change the connection mode before starting, or **Local channel (last settings)** to reuse your last public or local network settings. You can also choose the fixed address of an external channel that has App access.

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

A public invitation stops working when Piik App closes, the host computer sleeps, or the address is replaced (Cloudflare Tunnel temporary links may show Error 1033).

- **Want to meet friends right now:** create a room at [demo.piik.tv](https://demo.piik.tv) and send friends the new invitation.
- **HTTP 429 rate limit** (when requesting a Cloudflare Tunnel address): wait for the countdown in the App, or select **Stop** and switch to **Piik Tunnel** or [demo.piik.tv](https://demo.piik.tv).
- **Address unreachable or Error 1033:** follow the steps below to confirm the host App is still running, the link is current, or get a fresh address.
- **If your friend sent you the link:**
  1. Open the complete invitation; if a freshly created link shows host-not-found or 503 during its first few seconds, wait a moment and refresh once.
  2. Ask your friend to check that Piik App is running and awake; for a temporary link, ask for a fresh one after an App restart.
  3. If it still times out, try a phone hotspot once.
- **If you sent the link:**
  1. Keep Piik App running and awake; open the invitation beside the room title and select **Copy** to confirm the current link.
  2. If you use **Cloudflare Tunnel**, try the link in your own browser. If it fails there too, select **Get another address** beside **Channel address** in the launcher and confirm. Friends using the old address will disconnect. Send them the new invitation.

**If chat works but voice or video won’t connect**, see [If you can’t watch a shared picture](#if-you-cant-watch-a-shared-picture). The demo channel at `demo.piik.tv` does not offer Piik Server forwarding.

<details>
<summary>Details: switching tunnels, Piik Tunnel notices, HTTP 429 and your own address</summary>

- **Cloudflare Tunnel retries and HTTP 429:** if a request fails before getting an address, the App can retry up to three times at one-second intervals. For **HTTP 429**, the App honors any delay it receives from Cloudflare starting with the first retry. If no delay reaches the desktop App, the countdown shows its own retry interval. Repeated failures can extend the wait. Select **Stop** to cancel automatic retries.
- **Piik Tunnel** (`piik.cc` or self-hosted):
  - After a temporary drop, the App reconnects to the same server. The **Channel address** shown in the launcher stays the same across App restarts.
  - If asked for a **Join key**, enter it beside **Retry** and retry.
  - If the address says it is in use on another device, select **Use here** on the device you want to publish from.
  - If revoked or invalid, select **Get a new address** in Piik Tunnel mode.
  - If your App version is no longer supported, update Piik App ([version guide](./getting-started.md#version-compatibility-and-upgrades)).
  - When you stop the channel or switch modes, the address appears offline. **Revoke address** permanently disables it without requesting a replacement.
  - To replace an active address, warn friends before you confirm **Get another address**. Anyone using the old address will disconnect. Piik Tunnel permanently revokes it before requesting a new one. If that request fails, the old link stays invalid. Send a fresh invitation once the new address works.
  - If this device can't open the address, you can still copy it and test it from another network. After a missing HTTP response, the App checks again in a minute if the tunnel stays connected.
  - If another Piik channel answers, check the address before inviting friends. For a self-hosted tunnel, check wildcard DNS and TLS for `*.<domain>`.
- **Switch tunnels on your local channel:** on the launcher, open **Change settings → Public access → Automatic**, select **Piik Tunnel** or **Cloudflare Tunnel** (expand **Piik Tunnel server address** to change nodes). Viewing or cancelling leaves the channel running; **Restart channel** interrupts calls and shares—resend the new invitation once ready.
- **Your own domain, DDNS or virtual LAN:** under **Public access → Your own**, set up a [reverse proxy](./network.md#use-an-existing-public-address) or [frp](./frp.md); if everyone shares a [virtual LAN](./network.md#optional-a-virtual-lan), use **Local network**. If your permanent domain fails, ask the channel operator to check server and proxy settings.

</details>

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

When the screen stays on **Reconnecting to the channel** or says **Couldn’t connect to this channel**:

1. Expand **Connection help** on the connection screen; if **Reconnect** appears, try it once. To check connection status and look for network addresses, select **More options → Report a problem → Connection check → Check**.
2. Follow the exact message shown in **Connection help**:
   - **“This channel has reached its connection limit.”** or **“The channel service is temporarily unavailable.”** → Try again later. If this continues, contact the channel administrator.
   - **“The channel may not be open yet, or the link has changed.”** → Ask the host to start the channel or send you the current link.
   - **“Couldn’t confirm a Piik channel at this address.”** → Check the complete current link with whoever sent it (for a temporary link, check that their App is running).
   - **“The channel address responded, but you’re not connected yet.”** → Try a phone hotspot or another browser once; if it still fails, contact the channel administrator.
   - **You can already chat in the room, and only picture or voice fails** → The channel itself is connected; go straight to [If you can’t watch a shared picture](#if-you-cant-watch-a-shared-picture).

<details>
<summary>Self-hosted channel administrators only: check WebSocket proxying</summary>

Confirm that your reverse proxy forwards WebSockets to the same Piik service that serves the webpage, and inspect the proxy logs, upstream target and exact browser origin. [server setup](../../crates/server/README.md#run)

</details>

#### If you can’t create a room

When room creation fails, check the channel connection. Room creation
uses the channel's established WebSocket. If Piik says the room does not meet the
channel's creation policy, ask the channel owner which rooms guests can create.
If the WebSocket returns HTTP 403, check the Piik log for **WebSocket origin mismatch**. Compare the browser’s scheme, host and port with the App’s public address or the Server’s `PIIK_WEB_ORIGIN` and `PIIK_INVITATION_ORIGIN`. Check the proxy logs and upstream service too. [Server setup](../../crates/server/README.md#run)

### If the page can’t connect to Piik App

Open Piik App and keep it running. Click **App → Retry** in the webpage, then
allow access to this device or local network if your browser asks. Some browsers
do not allow HTTPS pages to connect to a local App at all—if no prompt appears
or connecting keeps failing while Piik App is running, try another supported
browser or open the channel directly in Piik App (**Open a channel or invitation**).
If **Open approval page** opens no page, allow popups
for this web address and try again.

If the page says **Piik App is running but couldn’t reach this channel**, check
the system proxy and your network. Piik App follows the system proxy settings,
not a proxy set by a browser extension.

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
2. Try **Download** or **View image**. If the room host reconnects, an interrupted download may resume from the last part written. Keep the page open. If the download still says it’s waiting after the room returns, you don’t need to select **Download** again. It can resume when the sender returns with the file. If the download fails, retry when the original is available. **Cancel download** ends the transfer and discards partial progress.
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

1. The sharer shares an App window or screen and checks that **Remote control** is on.
2. Check the sharer against [supported platforms and gamepad setup](./remote-control.md#use-a-gamepad).
   The sharer installs external drivers from the official source; Piik includes no
   input SDK or driver. Turn Remote control off and on after installation.
3. The Viewer connects a standard-layout controller and presses a button so the
   browser detects it, then obtains remote control. Keep the viewing page focused
   and join the corresponding player in the game. If all controller slots are
   occupied, disconnect an unused controller or end that watcher's remote control.

Watchers only need their browser. Driver checks and installation belong on the sharer.

## Local networks, your own domain, and existing channels

For pictures, voice or file content that cannot connect after the basic checks,
use the [network guide](./network.md). It groups browser restrictions, network
comparisons, virtual-LAN solutions and router checks. Chat/history problems
start with [channel connection and hosting](#if-chat-or-history-wont-load).

## Reporting a problem

Before refreshing or closing the affected page, open **More options → Report a problem**.
Redaction is on by default and hides IP addresses, hostnames and ports. Keep it on for public reports.
Select **Export diagnostic report**. If Piik can’t confirm the save,
check your downloads or the location you chose.

Only the App connected when you started the export can combine its records
with the page report in a ZIP. If you switch Apps before the page sends its
report, or an older App can’t confirm its identity, Piik exports the page
records as JSON. For App records, export from the original App’s launcher.

While waiting for the App, you may see **Export page logs only (JSON)** (**Save page report only** on 3.2.1 pages). Selecting it stops the wait and exports only the page logs.
**Cancel** in the export window stops a pending export. If saving has already
started or the window closes without a result, check your downloads before
trying again.

In a channel, open **More options → Report a problem → Connection check**. The check runs only when you select **Check**.
If the button is missing, open the channel page instead of the App launcher. On 3.1 pages, use **Export diagnostic report**. On 3.2.x and 3.3.0 pages, an existing channel connection can count as success without a new site check.

- **Channel** can check the current site at `/healthz`. If the page still shows a connection but the check fails, **Channel service** shows the result. An existing call may keep working even when new connections fail.
- **App** shows the current connection status. The check doesn't search for a local App.
- **Network addresses** shows what kinds of addresses the browser found during ICE gathering. Finding an address doesn't guarantee that voice or video can reach a friend.

Review the report, then select **Report on GitHub** to open a public issue form with a short summary.
You decide whether to attach the file. Without a GitHub account, select **Copy environment info**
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
