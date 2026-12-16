# Share and watch pictures

English · [简体中文](./sharing.zh-CN.md) · [Documentation](./README.md)

In a Piik room, you can share a window, screen or camera with friends. Several people can share at once, and you choose which pictures to watch.

## Start sharing

1. In the room, select **Start sharing**. If the compact toolbar shows a share count, select that button first.
2. Choose what you want to share:
   - **An application window:** In Piik App, choose **Apps / Windows**, then select the window.
   - **A whole screen:** In Piik App, choose **Screens**, then select the screen.
   - **A browser tab or a browser-selected window:** Choose **Browser → Share a screen**, then use the browser's chooser.
   - **A camera:** Choose **Camera**, allow camera access, then select its preview.
   - **OBS output:** Choose **OBS**, then follow [Share from OBS](#share-from-obs).
3. If you picked a window, screen or camera from Piik’s list, check the sound options, then select **Start sharing**. In a browser or system chooser, choose whether to include audio if offered and confirm there.
4. Check your local preview.

Friends select **Watch** on your share to see it. To invite them, see [Invite friends](./getting-started.md#invite-friends).


**Note:** Sound capture depends on the device and selected source. A camera shares picture only; add its microphone under **Share settings → Sound**. iPhone and iPad screen sharing doesn't include system sound.

## Replace what you're sharing

On your own picture, select **Switch source**, then choose the new window, screen or camera. In the Piik App list, click the new source once, then select **Switch**. For a synchronized video, the same action opens **Switch video**; follow the video selection steps below.

Check that the new picture appears before closing its source. If the replacement reports an error, follow that message and check the current share before trying again.

## Watch and arrange pictures

1. On a friend's share, select **Watch**.
2. To watch more than one, select **Watch** on each picture you want.
3. Select **Focus** on the picture you want to enlarge. Select **Grid view** on that picture to see them all together again.

The eye beside a share shows how many people are watching. Select it to see their names.

Switching rooms keeps your shares, viewing and voice running, including their sound. Use **Return** in the activity strip to return to another room's picture.

### Use playback controls

Move the pointer over a picture, or tap it, to show its playback bar. Choose an action:

- **Pause or change volume:** Use the playback controls for the picture you are watching. For an ordinary screen share, these changes affect only you.
- **Change how the picture fits:** Open **Playback settings** for fit, rotation and on-screen chat.
- **Adjust playback buffering:** Open **Playback settings → Playback & connection settings** and change **Total buffer target** if available. A larger buffer adds playback delay to incoming shared screens.
- **Enlarge the picture:** Choose theater mode or **Fullscreen**.
- **Keep a picture above other windows:** Choose **Picture in picture** when your browser offers it.
- **Keep chat and voice nearby:** Open the [room window](./room-tools.md#keep-the-room-beside-a-picture-or-game).

**Note:** Your **Local preview** stays silent on your device. Its source-sound controls change the sound you send to friends. A preview paused in the background doesn't mean your share has stopped.

To choose headphones or speakers, open **Personal settings** (the sliders icon beside your name at the bottom-left) → **Audio & voice**, then choose a **Playback device**. Website players and separate webpage windows may use the system's playback device instead.

## Stop watching or sharing

To close a picture you are watching, select **Stop watching**. Other pictures and the person's share keep going.

Select **Pause sharing** beside **Stop sharing** to pause that picture and its audio. Select it again to resume. Room voice is separate.

To end your own share, select **Stop sharing**. Its source sound, commentary and remote control also end; chat and joined room voice continue. To leave voice, select **Leave voice**.

Closing or refreshing the Piik page ends the activities started by that page. To share again after reopening it, select **Start sharing**.

## Change share settings

1. Select **Start sharing**. The right column shows the source options, picture and sound settings. On phones and narrow screens, look below the source list for the sound switch and select **More options** for the other settings. To adjust an active share, use **Share settings** on that picture.
2. Under **Picture**, choose a quality preset.

Piik adjusts picture quality within your chosen settings as the content and network change.


Expand **Fine-tune picture** to set the resolution, frame rate and bitrate limits. **Resolution limit** keeps the picture's proportions. You can change **Video codec** during sharing if the source supports it. Otherwise, choose a codec before your next share.

For supported Piik App capture sources, **Encoding method** offers **Automatic**, **Hardware** or **Software** where available. If hardware encoding is unavailable, Piik may use software. If the setting is locked, choose it before starting your next share.

### Name your share

In that share's **Share settings**, expand **Share title**, enter a name, then select **Save**.

The name stays when you switch sources. Clear the field and save to use the source's name again.

## Watch a webpage video together

Piik follows the sharing person's play, pause, position and speed. Each viewer controls their own volume. When the video can play directly from its website, each device loads it there; if it needs forwarding, viewers receive it from the sharing person's App.

1. Select **Start sharing → Browser → Watch together**.
2. Enter the **Video or webpage URL**.
3. Select **Start watching together** or **Open webpage and select video**, whichever appears.
4. If a webpage opens, play the video there and sign in if needed. Return to Piik and select the video.
5. If Piik shows a preview, play it to check the selection, then select **Start watching together**.

Friends select **Watch** in the room. Supported direct or forwarded videos can be watched in a browser without installing Piik App.

**Note:** Forwarding uses the sharing device's upload bandwidth and a room connection. Keep that App and the Piik page running. If Piik hides the source webpage, leave it open; closing it can end the shared video.

<details>
<summary>Choose another video or playback method</summary>

On your shared video, select **Switch source** to open **Switch video**. Use **Choose another video on this page** to choose an episode or another player, or **Change address** for another page.

If Piik selects the wrong video, use **Choose another video** or **Choose playback source** in the preview to return to the selection. Under **Choose the playback method yourself**, choose the video and then the source or tracks you want. Play the preview before confirming.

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

Where offered, **Audio track for me** changes your own audio track. On a device that controls playback volume itself, use its volume buttons.

</details>

If the video doesn't start, play it on the original website and check your access there, then retry or choose another source. See [Troubleshooting](./troubleshooting.md).

## Share from OBS

1. On the computer running OBS, open Piik App and enter the room.
2. Select **Start sharing → OBS**. Copy **Server** and **Bearer Token** into OBS under **Settings → Stream** with **Service** set to **WHIP**. Use the copy button beside the token to copy it without revealing it.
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

1. On your active share, open **Share settings → Sound**.
2. Turn on **Microphone or virtual audio input**.
3. Choose the input device and adjust its volume.

Viewers hear this commentary as part of the picture's sound, without joining room voice. It starts off for each new share and ends when the share stops.

**Tip:** If you already speak in [room voice](./room-tools.md#join-and-control-room-voice), leave share commentary off to avoid sending your voice twice.

## Share a camera or virtual audio input

1. Select **Start sharing → Camera**.
2. Allow camera access, then select the camera preview you want to share.

A camera supplies picture only. Add its microphone through **Share settings → Sound → Microphone or virtual audio input**.

For OBS Virtual Camera, start the virtual camera in OBS before selecting it in Piik. To include OBS sound, configure a virtual audio input using the [OBS audio-routing guide](https://obsproject.com/kb/video-call-streaming-tutorial/), then choose that input in Piik's share sound settings. Turn off voice processing for music or audio already processed by another application.

## Exclude a voice app from screen audio

Sharing system sound can include your friends' voices and send them back as an echo. When possible, choose only the game or player under **Apps / Windows**, with its own **Application sound**.

To share the whole screen with a voice application excluded on Windows:

1. Open **Start sharing → Screens** and turn on **Share device audio**.
2. Under **Exclude application audio**, choose the application playing the call. If it isn't listed, open its window and refresh the list.
3. Choose the screen to share.

You can adjust available sound options later under **Share settings → Sound**.

**Note:** If voice and the content you want to share play in the same application, excluding that application removes both. Use a separate application or playback device for voice.

<details>
<summary>Share sound from one playback device</summary>

Under **Screens**, turn on **Share device audio**, then choose the playback device under **Share sound from**. **Default device** follows Windows.

A selected device shares only its own sound. If it disconnects, picture and microphone sharing continue without that source sound. To exclude an application, choose **Default device** first.

</details>

If friends still hear an echo, see [Echo or unwanted application audio](./troubleshooting.md#if-you-hear-an-echo-or-another-app).

**See also**

- [Get started with Piik](./getting-started.md)
- [Chat and talk with friends](./room-tools.md)
- [Remote control and co-play](./remote-control.md)
- [Troubleshooting](./troubleshooting.md)
