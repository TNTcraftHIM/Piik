# Remote control and co-play

English · [简体中文](./remote-control.zh-CN.md) · [Documentation](./README.md)

With **Remote control**, you can let a friend operate the computer you're sharing. You share through Piik App; your friend watches and requests control in a browser. To play a local multiplayer game together, see [Co-play](#co-play).

## Allow a friend to control your computer

1. In Piik App, start a share using **Windows** or **Screens**.
2. On Windows and macOS, friends can request control right away. With **Ask each time**, you decide who can control your computer. To manage requests, open **Share settings → Remote control** on your picture. Older pages show **Remote control** below the picture. On Linux or an older App, first select **Ask each time** and turn it on. Follow any system permission prompts.
3. Check your friend's name in the request bar and select **Allow** or **Decline**. Only you see the request, even if you switch rooms. You can also turn on a sound for requests.

If the built-in Windows App window is in the background, you may get a system notification. Windows can silence it. Selecting it brings Piik forward to check whether the request is still pending. You still need to select **Allow**.

**Warning:** An approved friend can use your computer's keyboard and mouse to open files, operate applications and change things on the computer. The picture's boundary doesn't restrict all keyboard actions. Approve people you trust; you can end control at any time.

**Note:** When sharing a window, return to that window after approving. Input pauses while another window is in front and resumes when you return.

## Request control of a friend's computer

1. In the room, select **Watch** on your friend's picture.
2. While the picture is playing, select **Request control** on its playback bar.
3. Wait for your friend's approval or enter the control password if prompted.

If **Request control** is disabled because your friend turned off requests, ask them to enable **Remote control** for this share.

Once you have control, use your mouse and keyboard on the picture. To withdraw a pending request, select **Cancel request**.

**Note:** Your viewing page needs HTTPS or a localhost address. A browser or camera share can't receive remote input. Android can control another computer but can't receive remote keyboard or mouse input.

## Decline a control request

When a request appears on your sharing page, select **Decline**. Your friend can continue watching.

## Stop remote control

Do one of the following:

- **Someone is controlling your computer:** Open **Remote control** and select **End control** for that person, or turn **Remote control** off to end everyone's control.
- **You are controlling a friend's computer:** Select **End control** on the viewing page.

Selecting **End control** for one person revokes only their current grant. Pausing the share clears all current grants and pending requests for that share. Both actions keep its authorization mode. With **All viewers**, or with the correct **Control password** in password mode, viewers can request control again when available without your approval.

To require individual approval again, use the **Stop control shortcut** on the shared computer. This ends all remote control, resets every source with control enabled to **Ask each time**, and clears its control password.

Changing the source or stopping the share ends control and clears pending requests. If you turn **Remote control** off, it stays off when you switch sources during that share.

When Piik switches the path for a share, it immediately stops sending input, releases held keys and buttons, and returns gamepads to neutral. If the same viewer keeps watching the same share, control can resume once the new picture appears. Only approved requests qualify. The 30-second limit starts at the first switch. Switching again doesn’t restart it. If the viewer loses the signaling connection while waiting, they need to request control again.

If the sharing App loses its signaling connection to the server, control ends even if the picture keeps playing. The authorization mode stays the same. Pausing or stopping the share, switching sources or ending control also cancels permission immediately. If permission ends or the wait expires, request control again.

**Tip:** On the shared computer, Ctrl+Alt+F10 stops remote input on Windows; on macOS, hold Control+Option+F10 until control ends. A quick tap can be missed. On Linux, use the confirmed system shortcut shown in the control panel. You can change **Stop control shortcut** in the sharer's panel, or **Exit control shortcut** in **Remote keyboard → Local controls** on the viewer's computer.

## Co-play

Co-play uses remote control. By default, one friend can control your share at a time. To let several friends join, turn on **Allow simultaneous control** before approving their requests. For a game that supports a shared keyboard:

1. The sharer opens **Remote control** and turns on **Allow simultaneous control**.
2. Each friend selects **Request control**.
3. The sharing person approves each request.
4. In the game, assign separate keys to each player, such as WASD and arrow keys.

Everyone uses the same computer keyboard and mouse pointer. Keyboard and mouse play needs no additional driver. If you want a separate controller for each player, use the gamepad steps below.

**Note:** Changing **Allow simultaneous control** ends existing approvals and requests. Text insertion from the remote keyboard is available with one controller; with several controllers, use individual keys instead.

## Use a gamepad

A friend's gamepad can appear as a separate Xbox 360 controller on a shared Windows computer.

1. On the shared Windows computer, install the official [ViGEmBus 1.22.0 release](https://github.com/nefarius/ViGEmBus/releases/tag/v1.22.0) and restart if its installer asks. Reuse an existing installation.
2. Share a window or screen in Piik App and check that **Remote control** is on.
3. On the viewing device, connect a standard-layout gamepad and press a button so the browser recognizes it.
4. Request control, then keep the viewing page in front and join as a controller player in the game.

Piik uses the first connected gamepad with the browser's standard mapping. One remote-control approval also covers that gamepad.

**Note:** Virtual gamepads are supported on the shared Windows x64 computer. Linux and macOS don't provide this gamepad output in Piik. Keyboard and mouse control still work without the driver. ViGEmBus is a discontinued project; the linked release is its final installer.

XInput has four controller slots in total, including devices already connected to the shared computer. If they're occupied, disconnect an unused controller or end that friend's control. Use the game's own controls to assign player numbers.

A disconnected gamepad releases that device while your control permission remains. When the viewing page or the shared window loses focus, buttons and sticks return to neutral.

See [The gamepad does not respond](./troubleshooting.md#if-a-gamepad-doesnt-respond) if the game doesn't detect it.

## Use mouse and touch controls

On a computer, use your mouse and keyboard on the controlled picture. For continuous camera movement in a game, select **Game mouse** beside **Remote keyboard** on the playback bar. Press Esc to release the mouse while keeping your control permission.

### Control the picture by touch

On a phone or tablet, use these gestures:

| Gesture | Action |
| --- | --- |
| Tap | Click at that position. |
| Hold and move | Drag an item. |
| Tap with two fingers | Right-click. |
| Swipe with two fingers | Scroll; when zoomed in, pan the picture. |
| Pinch | Zoom in or out. |

For a movable pointer, choose **Playback settings → Default touch mode → Trackpad**.

### Use the virtual gamepad

Once you have control, tap **Virtual gamepad** on the playback bar to show its buttons over the picture. If the picture is too small, it fills the page. Tap again to hide them.

Tap **Button settings** at the top of the picture. If the shared computer supports gamepads, you can switch between two layouts. Otherwise, you’ll see **Keys + mouse** only.

- **Gamepad** sends input to a [virtual Xbox 360 controller](#use-a-gamepad) on the shared Windows computer.
- **Keys + mouse:** Each button presses a key, a key combination or a mouse button. No gamepad driver is needed.

In **Button settings**, you can also:

- **Move a button:** Drag it. If the settings card covers it, drag the card away by its title.
- **Resize, change or remove a button:** Tap it, then choose an action.
- **Add a button:** Select **Add button**. In **Keys + mouse**, choose 2 to 4 keys to add them as one combination.
- **Change the opacity:** Drag the slider.
- **Return to the original layout:** Select **Reset**.

Landscape and portrait layouts are saved separately in this browser.

While the virtual gamepad is open, swiping the picture between its buttons moves the mouse, which turns the camera in many games. A tap still clicks at that position.

### Use the virtual mouse and keyboard

Tap the mini mouse to open its left and right buttons and scroll wheel. Drag its lower shell to move it; hold a mouse button while moving to drag an item. Tap the wheel to middle-click or swipe it to scroll.

To tuck the mini mouse away, leave it at the picture's edge. Tap the exposed part to bring it back. With the mouse expanded, two fingers pan or zoom the picture.

Open **Remote keyboard** for keys and shortcuts. Hold a key to keep it pressed, or select a modifier such as Ctrl before another key to send a combination. Under **Text**, enter or paste text, then select **Type remotely** to type it at the remote cursor. Some layout-specific keys are unavailable. If you are the only controller, try **Text** for those characters.

### Choose who can control

The sharing person chooses **Control permission** in the **Remote control** panel:

- **Ask each time:** Approve each request.
- **All viewers:** Anyone watching this share can take available control without individual approval. Select **Apply**.
- **Password:** Set a separate **Control password**, then select **Apply**. Friends enter it when requesting control.

Choose these options explicitly for each source. Applying another option or a new password ends current control and requests. Piik doesn't save the password. On Windows and macOS, switching sources while control is on returns to **Ask each time**.

**Note:** On macOS, allow Piik in **System Settings → Privacy & Security → Accessibility** when prompted. On Linux, use a supported desktop portal and choose the screen in the system dialog. Some system shortcuts and games don't accept remote input.

On Windows, controlling an administrator window may require restarting Piik App with **Run as administrator**. The sharing person confirms Windows permission prompts locally. Ordinary windows don't require this.

**See also**

- [Share and watch pictures](./sharing.md)
- [Chat and talk with friends](./room-tools.md)
- [Troubleshooting](./troubleshooting.md)
