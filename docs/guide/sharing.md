# Share and watch pictures

English · [简体中文](./sharing.zh-CN.md) · [Documentation](./README.md)

In a Piik room, you can share a window, screen or camera with friends. Several people can share at once, and you choose which pictures to watch.

## Start sharing

1. In the room, select **Start sharing**. If you’re already sharing, select the share count on the toolbar first.
2. Choose what you want to share:
   - **An application window:** In Piik App, choose **Windows**, then select the window.
   - **A whole screen:** In Piik App, choose **Screens**, then select the screen.
   - **A browser tab or a browser-selected window:** Choose **Browser → Share a screen**, then use the browser's chooser.
   - **A camera:** Choose **Camera**, allow camera access, then select its preview.
   - **OBS output:** Choose **OBS**, then follow [Share from OBS](#share-from-obs).
3. If you picked a window, screen or camera from Piik’s list, check the sound options, then select **Start sharing**. In a browser or system chooser, choose whether to include audio if offered and confirm there.
4. Check your local preview.

Friends select **Watch** on your share to see it. To invite them, see [Invite friends](./getting-started.md#invite-friends).


**Note:** Sound capture depends on the device and selected source. A camera shares picture only; add its sound with **Microphone** in **Share settings**. iPhone and iPad screen sharing doesn't include system sound.

## Replace what you're sharing

On your picture, select **Switch source**. On a narrow picture or an older page, open **Share settings → Source**. Choose the new window, screen or camera. In the Piik App list, click the source once, then select **Switch**.

For a synchronized video, **Switch source** opens **Switch video**.

To adjust the current share’s video or sound, open **Share settings** or use the controls in the source picker. Changes take effect immediately. **Switch** changes the source. When leaving OBS, the settings in the picker apply to the next capture.

Check that the new picture appears before closing its source. If the replacement reports an error, follow that message and check the current share before trying again.

## Watch and arrange pictures

1. On a friend's share, select **Watch**.
2. To watch more than one, select **Watch** on each picture you want.
3. Select **Focus** on the picture you want to enlarge. Select **Grid view** on that picture to see them all together again.

Find other shares under **Available to watch**. The list sits to the right of the pictures when it fits and below them otherwise. On a phone, when the sidebar covers the room, look at the top of the sidebar.

The eye beside a share shows how many people are watching. Select it to see their names.

Switching rooms keeps your shares, viewing and voice running, including their sound. Use **Return** in the activity strip to return to another room's picture.

### Use playback controls

Move the pointer over a picture, or tap it, to show its playback bar. Choose an action:

- **Pause or change volume:** Use the playback controls for the picture you are watching. For an ordinary screen share, these changes affect only you.
- **Change how the picture fits:** Open **Playback settings** for fit, rotation and on-screen chat.
- **Adjust playback buffering:** Open **Playback settings → Playback & connection settings**. If available, turn on **Increase playback buffering** to adjust **Total buffer target**. More buffering can smooth brief stalls but adds delay for you and anyone you forward to. This affects all shared screens received on this page.
- **Enlarge the picture:** Choose **Theater mode** or **Fullscreen**. In theater mode, the sidebar button and any current call controls stay below the picture. On supported phones, turn sideways while watching a friend’s single or focused picture to enter theater mode. Turn upright to leave it. On supported phones, fullscreen controls turn with the picture.
- **Keep a picture above other windows:** Choose **Picture in picture** when your browser offers it.
- **Keep chat and voice nearby:** Open the [room window](./room-tools.md#keep-the-room-beside-a-picture-or-game).

**Note:** Your **Local preview** stays silent on your device. Its source-sound controls change the sound you send to friends. A preview paused in the background doesn't mean your share has stopped.

To choose headphones or speakers, open **Personal settings → Audio & voice**, then choose a **Playback device**. Website players and separate webpage windows may use the system's playback device instead.

## Stop watching or sharing

To close a picture you are watching, select **Stop watching**. Other pictures and the person's share keep going.

Select **Pause sharing** beside **Stop sharing** to pause that picture and its audio. Select it again to resume. Room voice is separate.

To end your own share, select **Stop sharing**. Its source sound, commentary and remote control also end; chat and joined room voice continue. To leave voice, select **Leave voice**.

If the friend hosting the room reloads their page, keep yours open. Your browser waits up to 20 seconds for the original room to return and confirm your access. It then tries to resume sharing, voice and viewing. You can still stop sharing, leave voice or stop watching. If the App was capturing your screen, start sharing it again.

The room can return before the picture you were watching. Piik waits up to another 20 seconds for that share, then shows it as ended. If another picture is still on screen, the ended share makes room for it. Otherwise, shares you can watch next appear in its place, each with a **Watch** button. Piik follows the same share again if it returns. To stop following it, select **Stop watching** while waiting or **Dismiss notice** after the share ends. Piik also stops following an ended share when you start watching another one from the same person in that room.

Closing or refreshing the Piik page ends the activities started by that page. To share again after reopening it, select **Start sharing**.

## Change share settings

1. Select **Start sharing**. The right column shows the source options, picture and sound settings. On phones and narrow screens, look below the source list for the sound switch and select **More options** for the other settings. To adjust an active share, use **Share settings** on that picture.
2. Under **Video**, choose a quality preset.

Piik adjusts picture quality within your chosen settings as the content and network change.

Expand **Fine-tune video** to set the resolution, frame rate and bitrate limits. Under **Resolution limit**, choose a preset or enter a width and height under **Custom** below the presets. Piik keeps the picture’s proportions. You can change **Video codec** during sharing if the source supports it. Otherwise, choose a codec before your next share.

For documents or code, choose **Clarity** if **Video preference** appears under **Fine-tune video**. When bandwidth is limited, Piik prioritizes detail and motion may look less smooth. If the option is missing, zoom in on the text in the original app.

With **Video codec** set to **Auto**, Piik uses only H.264 or VP8. To use AV1 or HEVC, select it manually under **More codecs** if available.

Choose a specific codec to use it from the first frame. If a viewer can't play that codec, only that video is affected. Their audio and other viewers' pictures can continue. If the App doesn't support your encoding settings, update the sharing App or set **Video codec** to **Auto**.

For an App window or screen share, choosing a codec reveals **Encoding method**. Changing codecs resets the method to **Auto**. Setting **Video codec** to **Auto** hides the method and clears the previous choice. For browser capture, the browser chooses the method.

- **Auto** tries hardware first, then software for the same codec.
- **Hardware** uses only a hardware encoder.
- **Software** uses only a software encoder.

On Windows, choose **Video codec → More codecs → AV1** and **Encoding method → Software** to use the App's built-in AV1 software encoder. Sending HEVC from the Windows App requires a hardware encoder.

If Piik can't start with your settings, it reports an error. Try **Auto** or choose another codec or method. If a change fails during sharing, the previous settings stay in effect. When sending statistics are available, see **Video codec** and **Encoder** under **Detailed metrics → Encoding and capture** for the actual output.

### Name your share

In that share's **Share settings**, expand **Share title**, enter a name, then select **Save**.

The name stays when you switch sources. Clear the field and save to use the default title again.

## Watch a video from your device together

1. In the room, select **Start sharing → Browser → Watch together → Choose a video on this device**. Pick an MP4, MOV or WebM file. On Android, if **Recent** is empty, open the folder where you saved the video, such as **Downloads**.
2. Check the picture and sound in your private preview, then select **Start watching together**. Friends select **Watch** to follow your playback.

Keep the sharing page open. Your device uploads parts of the original file on demand. [Viewers and forwarding devices may save the entire file](./privacy.md), including embedded metadata. To share only what plays on screen, share the player window instead.

Select **Stop sharing** on your video to end the share. Pausing playback does not stop sharing. Closing or reloading the sharing page ends the share. Even if you return as the same person, you need to select the file again.

If the page stays open through a connection loss, Piik can try to resume from the same file when the original room confirms your access again. After a long interruption, if your friends no longer see the video, ask them to select **Watch** again once it is available.

Older pages lack the file picker. Playback depends on each browser and the codecs in the file. Some browsers can play a WebM file on your device but cannot receive it from a friend. Try opening the channel over HTTPS or choose an MP4 that plays on both devices.

## Watch a webpage video together

Piik follows the sharing person's play, pause, position and speed. Each viewer controls their own volume. When the video can play directly from its website, each device loads it there; if it needs forwarding, viewers receive it from the sharing person's App.

1. Select **Start sharing → Browser → Watch together**.
2. Enter the **Video or webpage URL**.
3. Select **Start watching together** or **Open webpage and select video**, whichever appears.
4. If a webpage opens, play the video there and sign in if needed. Return to Piik and select the video.
5. If Piik shows a preview, play it to check the selection, then select **Start watching together**.

If you’re sharing a video in Piik’s player, focus the video or its timeline. Space plays or pauses for everyone. When seeking is available, Left and Right move five seconds at a time. Hold an arrow to preview the position and release it to move everyone there. Push to talk takes priority if it uses the same key.

Friends select **Watch** in the room. Supported direct or forwarded videos can be watched in a browser without installing Piik App.

**Note:** Forwarding uses the sharing device's upload bandwidth and a room connection. Keep that App and the Piik page running. If Piik hides the source webpage, leave it open; closing it can end the shared video.

<details>
<summary>Choose another video or playback method</summary>

On your shared video, select **Switch source** to open **Switch video**. Use **Choose another video on this page** to choose an episode or another player, or **Change address** for another page.

If Piik selects the wrong video, use **Choose another video** or **Choose playback source** in the preview to return to the selection. Under **Choose the playback method yourself**, choose the video and then the source or tracks you want. Play the preview before confirming.

If a public playlist points to a video on your home network, open the video directly on your media server before sharing. Piik App limits where a forwarded video can load its tracks and segments from.

**Track options** lets you choose a video track and, where offered, its audio track. **Video only, without audio** leaves the share silent. Select **Use these tracks**, then preview and confirm.

</details>

<details>
<summary>Synchronize the original webpage player</summary>

Use this when you want each person to watch in the website's own player:

1. In the App webpage selection, expand **Choose the playback method yourself** and choose the video.
2. Choose **Sync video on its webpage**, then start watching together.
3. Each viewer opens the page in their own Piik App, signs in if needed and selects the matching video.

Each device plays from the website and follows the sharer's player. Each person needs their own access to the content.

**Note:** Original-page playback requires a Piik App that supports webpage playback. This synchronizes the selected video; it doesn't share your login, entire browser page or document edits. To show the whole page, use **Browser → Share a screen** instead.

</details>

<details>
<summary>Choose how you receive a video</summary>

In **Playback settings → Receiving method**, choose **Play directly from website** or **Receive from sharer** when the video offers those choices. This changes only your playback.

Piik may switch to receiving from the sharer when direct playback fails and a forwarded source is available. A method you select yourself stays selected.

For HLS or DASH videos, open **Playback settings**. If the player offers several audio tracks, use **Audio track for me** to choose one. If subtitles are available, choose a track or **Off** under **Subtitles**. These choices affect only your playback. If your device controls the volume, use its volume buttons.

</details>

If the video doesn't start, play it on the original website and check your access there, then retry or choose another source. See [Troubleshooting](./troubleshooting.md).

## Share from OBS

1. On the computer running OBS, open Piik App and enter the room.
2. Select **Start sharing → OBS**. Copy **Server** and **Bearer Token** into OBS under **Settings → Stream** with **Service** set to **WHIP**. In Piik, use the copy button beside each value. Keep the token out of screenshots and screen shares.
3. In OBS, choose H.264 video and Opus audio, then select **Start Streaming**. You can check the input status in Piik before anyone sees the picture.
4. Select **Start sharing** in Piik. Friends can now select **Watch** once the picture arrives.

You can also start sharing in Piik first. Your tile shows the connection details until OBS sends the picture. Switching sources or closing the picker before you start sharing discards these connection details. The [OBS WHIP guide](https://obsproject.com/kb/whip-streaming-guide) shows where to enter them.

If you stop streaming in OBS, restart with the same settings. Friends who keep the waiting picture open will rejoin automatically. While Piik is waiting for a picture, the connection details appear on your tile. During a live stream, open the share’s settings and expand **OBS stream settings** to see them. To end the share, select **Stop sharing** in Piik or close the Piik page that started it.

If Piik reports an unsupported format, stop streaming and check **OBS stream settings** in Piik. Adjust the format in OBS, then restart the stream. If your OBS build can't use WHIP, use its virtual camera as described below.

OBS controls the original encoder, resolution and frame rate. Piik can forward
that picture or convert it for a viewer's connection and supported format when
the App has a compatible decoder and encoder. Changing Piik's delivery does not
change your OBS output settings.

**If the picture stalls**, open **View → Stats** in OBS and compare Piik's
local preview with what a friend sees.

- **OBS misses frames due to rendering or encoding lag.** In OBS **Settings → Video**,
  lower the output resolution or frame rate. Change one setting at a time and
  restart the stream to compare. See the [OBS performance guide](https://obsproject.com/kb/encoding-performance-troubleshooting).
- **OBS runs smoothly but Piik's preview or a viewer's picture freezes.**
  Export Piik diagnostics during the stall and save the OBS stats or log from
  the same time. Note which screens froze. If you stream with constant QP (CQP),
  stop streaming and try constant bitrate (CBR) under **Settings → Output → Streaming**.
  Compare the same scene and leave your recording settings alone. CBR can
  reduce bitrate swings, though individual keyframes can still be large.

## Add your microphone to a share

1. On your active share, open **Share settings**.
2. Select **Microphone** at the top.
3. Under **Sound**, choose the input device and adjust its volume.

Viewers hear this commentary as part of the picture's sound, without joining room voice. It starts off for each new share and ends when the share stops.

**Tip:** If you already speak in [room voice](./room-tools.md#join-and-control-room-voice), leave share commentary off to avoid sending your voice twice.

## Share a camera or virtual audio input

1. Select **Start sharing → Camera**.
2. Allow camera access, then select the camera preview you want to share.

A camera supplies picture only. To add sound, turn on **Microphone** in **Share settings**, then choose the microphone or virtual audio input under **Sound**.

For OBS Virtual Camera, start the virtual camera in OBS before selecting it in Piik. To include OBS sound, configure a virtual audio input using the [OBS audio-routing guide](https://obsproject.com/kb/video-call-streaming-tutorial/), then choose that input in Piik's share sound settings. Turn off voice processing for music or audio already processed by another application.

## Exclude a voice app from screen audio

Sharing system sound can include your friends' voices and send them back as an echo. When possible, choose only the game or player under **Windows** and turn on **Share this application’s sound**.

To share the whole screen with a voice application excluded on Windows:

1. Open **Start sharing → Screens** and turn on **Share device audio**.
2. Under **Exclude application audio**, choose the application playing the call. If it isn't listed, open its window and refresh the list.
3. Choose the screen to share.

You can adjust available sound options later under **Share settings → Sound**.

**Note:** If voice and the content you want to share play in the same application, excluding that application removes both. Use a separate application or playback device for voice.

<details>
<summary>Share sound from one sound source</summary>

Under **Screens**, turn on **Share device audio**, then choose the playback device under **Sound source**. **Default device** follows Windows.

A selected device shares only its own sound. If it disconnects, picture and microphone sharing continue without that source sound. To exclude an application, choose **Default device** first.

</details>

If friends still hear an echo, see [Echo or unwanted application audio](./troubleshooting.md#if-you-hear-an-echo-or-another-app).

**See also**

- [Get started with Piik](./getting-started.md)
- [Chat and talk with friends](./room-tools.md)
- [Remote control and co-play](./remote-control.md)
- [Troubleshooting](./troubleshooting.md)
