# Remote control and co-play

English · [简体中文](./remote-control.zh-CN.md) · [Documentation](./README.md)

With **Remote control**, you can let a friend operate the computer you're sharing. You share through Piik App; your friend watches and requests control in a browser. To play a local multiplayer game together, see [Co-play](#co-play).

## Allow a friend to control your computer

On the computer you want to share:

1. In Piik App, start a share using **Apps / Windows** or **Screens**.
2. Below your own picture, open **Remote control** and turn it on.
3. Keep **Ask each time** selected.
4. When your friend's request appears, select **Allow**.

**Warning:** An approved friend can use your computer's keyboard and mouse to open files, operate applications and change things on the computer. The picture's boundary doesn't restrict all keyboard actions. Approve people you trust; you can end control at any time.

**Note:** When sharing a window, return to that window after approving. Input pauses while another window is in front and resumes when you return.

## Request control of a friend's computer

1. In the room, select **Watch** on your friend's picture.
2. While the picture is playing, select **Request control** on its playback bar.
3. Wait for your friend to allow the request. If the share asks for a control password, enter the password your friend gave you.

When Piik shows **Controlling**, use your mouse and keyboard on the picture. To withdraw a pending request, select **Cancel request**.

**Note:** Your viewing page needs HTTPS or a localhost address. A browser or camera share can't receive remote input. Android can control another computer but can't receive remote keyboard or mouse input.

## Decline a control request

When a request appears on your sharing page, select **Decline**. Your friend can continue watching.

## Stop remote control

Do one of the following:

- **Someone is controlling your computer:** Open **Remote control** and select **End control** for that person, or turn **Remote control** off to end everyone's control.
- **You are controlling a friend's computer:** Select **End control** on the viewing page.

Changing the source or stopping the share also ends remote control. A lost input connection needs a new request.

**Tip:** On the shared computer, Ctrl+Alt+F10 stops remote input on Windows; Control+Option+F10 does so on macOS. On Linux, use the confirmed system shortcut shown in the control panel. You can change **Stop control shortcut** in the sharer's panel, or **Exit control shortcut** in the viewer's **Remote keyboard → Local controls**.

## Co-play

Co-play uses remote control. By default, one friend can control your share at a time. To let several friends join, turn on **Allow simultaneous control** before approving their requests. For a game that supports a shared keyboard:

1. The sharing person turns on **Remote control**, then **Allow simultaneous control**.
2. Each friend selects **Request control**.
3. The sharing person approves each request.
4. In the game, assign separate keys to each player, such as WASD and arrow keys.

Everyone uses the same computer keyboard and mouse pointer. Keyboard and mouse play needs no additional driver. If you want a separate controller for each player, use the gamepad steps below.

**Note:** Changing **Allow simultaneous control** ends existing approvals and requests. Text insertion from the remote keyboard is available with one controller; with several controllers, use individual keys instead.

## Use a gamepad

A friend's gamepad can appear as a separate Xbox 360 controller on a shared Windows computer.

1. On the shared Windows computer, install the official [ViGEmBus 1.22.0 release](https://github.com/nefarius/ViGEmBus/releases/tag/v1.22.0) and restart if its installer asks. Reuse an existing installation.
2. Open Piik App and turn on **Remote control**.
3. On the viewing device, connect a standard-layout gamepad and press a button so the browser recognizes it.
4. Request control, then keep the viewing page in front and join as a controller player in the game.

Piik uses the first connected gamepad with the browser's standard mapping. One remote-control approval also covers that gamepad.

**Note:** Virtual gamepads are supported on the shared Windows x64 computer. Linux and macOS don't provide this gamepad output in Piik. Keyboard and mouse control still work without the driver. ViGEmBus is a discontinued project; the linked release is its final installer.

XInput has four controller slots in total, including devices already connected to the shared computer. If they're occupied, disconnect an unused controller or end that friend's control. Use the game's own controls to assign player numbers.

A disconnected gamepad releases that device while your control permission remains. When the viewing page or the shared window loses focus, buttons and sticks return to neutral.

See [The gamepad does not respond](./troubleshooting.md#if-a-gamepad-doesnt-respond) if the game doesn't detect it.

## Use mouse and touch controls

On a computer, use your mouse and keyboard on the controlled picture. For continuous camera movement in a game, turn on **Game mouse**. Press Esc to release the mouse while keeping your control permission.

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

To open a virtual stick, tap its **L** or **R** handle at the picture's edge. Drag the handle to reposition it. In **Keys + mouse**, the left stick presses WASD and the right stick moves the mouse; lifting your finger releases its input.

In **Remote keyboard → Local controls**, do one of the following:

- **Use analog controller sticks:** Choose **Stick mode → Gamepad**. This option appears when the shared App supports gamepads and no physical controller is connected on your viewing device.
- **Show the stick thumb only during touch:** Turn on **Show only while touching**.
- **Remove the virtual sticks and their handles:** Turn off **Virtual joysticks**.

**Note:** Keys + mouse maps to keyboard keys and mouse movement. Gamepad maps to a controller's analog sticks; it needs gamepad support on the shared computer.

### Use the virtual mouse and keyboard

Tap the mini mouse to open its left and right buttons and scroll wheel. Drag its lower shell to move it; hold a mouse button while moving to drag an item. Tap the wheel to middle-click or swipe it to scroll.

To tuck the mini mouse away, leave it at the picture's edge. Tap the exposed part to bring it back. With the mouse expanded, two fingers pan or zoom the picture.

Open **Remote keyboard** for keys and shortcuts. Hold a key to keep it pressed, or select a modifier such as Ctrl before another key to send a combination. Under **Text**, enter or paste text, then select **Type remotely** to type it at the remote cursor.

### Choose who can control

The sharing person chooses **Control permission** in the **Remote control** panel:

- **Ask each time:** Approve each request.
- **Room Viewers:** Let people watching this share take available control without individual approval. Select **Allow Viewers** to enable it.
- **Password:** Set a separate **Control password**, then select **Enable** or **Apply**. Friends enter it when requesting control.

These choices apply to the current source. Piik remembers the choice, but remote control starts off for a new share and control passwords aren't saved.

**Note:** On macOS, allow Piik in **System Settings → Privacy & Security → Accessibility** when prompted. On Linux, use a supported desktop portal and choose the screen in the system dialog. Some system shortcuts and games don't accept remote input.

On Windows, controlling an administrator window may require restarting Piik App with **Run as administrator**. The sharing person confirms Windows permission prompts locally. Ordinary windows don't require this.

**See also**

- [Share and watch pictures](./sharing.md)
- [Chat and talk with friends](./room-tools.md)
- [Troubleshooting](./troubleshooting.md)
