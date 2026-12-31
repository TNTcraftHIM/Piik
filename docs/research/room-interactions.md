# Room Interaction Design

This document records why 3.0 room interactions behave as they do: text,
reactions and danmaku, voice shortcuts, sound feedback, extensions, local OBS
input and attended remote control with co-play. The
[network model](./channel-network-design.md) owns responsibilities and activity
lifecycles, the [room-data model](./channel-storage-and-identity.md) owns
persistence and confirmed history, [visual language](../standards/visual-language.md#30-room-workspace)
owns the workspace, and the [remote-control standard](../standards/remote-control.md)
owns the grant contract. [Status](../status.md) owns the runnable boundary and
[TODO](../todo.md) the remaining work. The published 2.x research lives with
[rooms and access at v2.8.0](https://github.com/TNTcraftHIM/Piik/blob/v2.8.0/docs/standards/rooms-access.md#room-interactions).

## Text, Reactions And Danmaku

One `RoomInteractionSession` per joined room presents chat, reactions and the
optional danmaku overlay. Media generations, pause, source replacement and
route changes do not reset it. Confirmed chat comes from the room's
[confirmed history](./channel-storage-and-identity.md#confirmed-history).

Screens and synchronized watches share the same live-source reaction contract
and controls. Each source owns its counts until it ends. Their browser picture
surfaces use the room's existing chat overlay; pausing a watch leaves newly
received room messages visible, while hiding or retiring the surface releases
its overlay presentation.

- Reaction names are registered identifiers. A page ignores an unsupported
  effect after validation rather than failing the signaling session, following
  the command/response distinction in
  [Azure's extensible-enum guidance](https://github.com/microsoft/api-guidelines/blob/vNext/azure/Guidelines.md#enums--sdks-client-libraries).
- The session sends reactions only. One reaction is pending at a time, and a
  sender waits 800 ms after each accepted one; the Core room enforces the same
  interval per session. A reaction that is not confirmed within 5 seconds
  releases the send control and keeps its request identity, so a late result
  can still settle it and a retry keeps its nonce instead of committing a
  duplicate.
- Text and attachments go through the room's message owner instead. Each
  message keeps its own identity until it is confirmed or discarded, so
  retrying it resends its command with its nonce.
- The session keeps no messages: a new one starts its effects and is
  forgotten when they are over. At most eight reaction effects run at once,
  each lasting 2.4 seconds. Reconnection clears pending effects and never
  replays them.
- Danmaku is a projection of newly received chat, not another message kind,
  and is off by default. Text is cut to 280 code points. Three lanes each show
  the newest comment for 6 seconds at normal speed; settings scale text to
  80–130%, opacity to 40–100% and speed to 0.5–1.5×. The lane comes from the
  sender and event identity, so a missed message cannot shift a later one and
  bursts cannot build a playback queue. Native video-only fullscreen and video
  PiP cannot include HTML overlays.

### Presentation Synchronization

A subscription reply carries server time; the session estimates its offset
from the local round-trip midpoint and keeps it until reconnection. Effects
start at their remaining phase and never outlive one full effect, so late or
resumed effects do not replay. This is approximate alignment, limited by
round-trip asymmetry, queueing and clock drift; message order does not depend
on it. Lanes and participant motion use the same identity hash rather than a
shared random stream, which would drift whenever a client missed or hid an
event. This follows the same-input principle of
[Deterministic Lockstep](https://gafferongames.com/post/deterministic_lockstep/),
without lockstep waiting.

### Detached Interaction Window

[Document Picture-in-Picture](https://developer.chrome.com/docs/web-platform/document-picture-in-picture)
places the interaction panel in an always-on-top window through a React
portal. The room stays on the page. The two views share the session and
draft, and each keeps its own reading position. The
[specification](https://wicg.github.io/document-picture-in-picture/) requires a
secure context and user activation, and closing the opener closes the window.
Placement above exclusive fullscreen is not guaranteed. Transparent backgrounds
and mouse passthrough remain an
[upstream request](https://github.com/WICG/document-picture-in-picture/issues/99),
so CSS opacity is not offered as a misleading game-transparency control.
[Browser support](https://developer.mozilla.org/en-US/docs/Web/API/DocumentPictureInPicture#browser_compatibility)
is incomplete, so unsupported pages keep the in-page panel.

The Windows App can fix the room panel or active-speaker overlay above other
windows with mouse passthrough. Its main-room control adjusts that window's
opacity and remains reachable when the overlay is fully transparent. Unlocking
restores normal interaction and full opacity. This is a Native capability;
ordinary Browser picture-in-picture retains the limitations above.

### References

- [Meet reactions](https://support.google.com/meet/answer/13151720?hl=en)
  attach expressions to participants and let viewers reduce distraction; Piik
  keeps reactions outside the shared picture with a local display preference.
- [Microsoft participant cards](https://support.microsoft.com/en-us/outlook/profile-cards-in-microsoft-365)
  place person-specific actions on the selected person; Piik uses its couch.
- [Native popovers](https://developer.mozilla.org/en-US/docs/Web/API/Popover_API/Using)
  give top-layer placement, light dismissal and focus return without a second
  overlay framework.
- [ARIA log semantics](https://www.w3.org/TR/wai-aria-1.2/#log) give sequential,
  non-interrupting announcements beside visual effects.
- [Animation time](https://developer.mozilla.org/en-US/docs/Web/API/Animation/currentTime)
  lets a remounted effect seek to its remaining phase; the
  [clock comparison](https://developer.mozilla.org/en-US/docs/Web/API/Performance/now#ticking_during_sleep)
  shows why a monotonic clock alone would not solve sleep and resume.
- [niconico playback controls](https://help.nicochannel.jp/hc/ja/articles/4414625162777-%E5%8B%95%E7%94%BB%E3%81%AE%E8%A6%96%E8%81%B4%E6%96%B9%E6%B3%95)
  keep comment display optional and separate from delivery.

## Workspace Hierarchy

The workspace presents one site with rooms, without a domain chooser or
invitation gate. [Visual language](../standards/visual-language.md#30-room-workspace)
owns the composition and its [layout choice section](../standards/visual-language.md#30-room-layout-choice)
the screen-centred view. The grouping follows Discord's
[channel navigation and contextual chat](https://support.discord.com/hc/en-us/articles/4412085582359-Text-Channels-Text-Chat-In-Voice-Channels),
[personal voice controls](https://support.discord.com/hc/en-us/articles/33030151293079-Discord-Voice-Video-Streaming-Guide)
and [focus/pop-out views](https://support.discord.com/hc/en-us/articles/360041721052-Video-Calls).
Piik keeps its independent sharing lifecycle and couch rather than making a
voice call a prerequisite for watching or sharing; view changes and detached
tools present existing activities rather than creating another session.

Personal preferences use one settings editor; contextual shortcuts open its
relevant section. Frequent actions and room or source policy remain beside
their objects. Opening personal settings from a small room tool presents the
editor in the main workspace without resizing that tool or acquiring media.
The editor reuses each setting's existing scope, writer and lifetime rather
than introducing a combined configuration store. This follows the separation
of general settings and task-specific options in
[Apple's settings guidance](https://developer.apple.com/design/human-interface-guidelines/settings)
(reviewed 2026-12-06).

Room voice from the same source endpoint plays once locally across joined
rooms; mute and deafen apply per room. Different endpoints stay separate,
including those of one user.

Voice shortcuts work in the focused page or detached room tool. Ctrl+Shift+M
(Command on macOS) toggles the microphone across this endpoint's joined rooms:
with any microphone on, it mutes them all and cancels pending opens; with all
off, it restores the rooms whose microphones were last on, or else the current
member room most recently chosen. A join still waiting for microphone
permission ends when its room binding is lost. Ctrl+Shift+D applies the same
rule to listening. Both keys can be reassigned or cleared; text entry, IME
composition, shortcut recording, open menus and remote keyboard control take
priority, and a held key toggles once. Voice bindings exclude Ctrl+Alt+F1–F11
with any Shift or Win modifiers, because that family stops remote control. On
Windows the App can also register the keys as background shortcuts while the
user is in voice, sending each action to one user-selected approved App
connection; page shortcuts stay usable without it. A binding may be a single
key. The registration would take such a key from every other program, so a
binding without Ctrl, Alt or Command stays in the page, and the page holds no
registration when neither toggle has one to send.

The speaking overlay and compact voice row follow the selected joined voice
room; leaving it selects a remaining joined room, and leaving the last closes
the overlay.

### Identity And Share Titles

The custom avatar and the default Pawn fill the same seat on the couch and in
participant rows, with the same voice state, name tag and interaction target.
The [room-data model](./channel-storage-and-identity.md) owns image
preparation and synchronization.

A screen title belongs to its publication. Available capture metadata gives the
automatic name, with a Screen/Camera fallback; a user override survives source
replacement and clearing it restores automatic naming. Raw capture IDs and
paths never become a title, because private media paths stay private. Titles
live with the publication, not in saved history, and renaming replaces no
media path or input grant.

### Sound Feedback

Personal feedback sounds are on by default at 70% volume and set per browser
origin, grouped into four customizable cues: message, reaction, throw, and
voice. Built-in cues are synthesized purely with Web Audio API (including lazily
cached deterministic physical wet-foley PCM buffers for tomato and poop throws)
so they ship with no external audio assets. A new message from another user
(ignoring own messages and already-read history) stays silent when the
recipient is actively focused on that room in the main page or a focused
popout; when the window is hidden or unfocused, mentions and notifying replies
play a mention chime and other messages play the standard message alert; when
the main window is focused on a different room or overview, mentions and
notifying replies play the mention chime and other messages play a softer pop.
Tomato and poop throws (for their sender and target) and all 14 non-throw
reactions play tailored cues only while that room is visible (selected in an
unhidden main window or in a focused popout), bounded by a short reaction
cooldown (~160 ms) to prevent emoji-spam cacophony; hidden or non-selected
background rooms stay silent. Voice cues (wooden fifth join/leave and studio
switch unmute/mute) play regardless of foreground or background focus on self
join, leave, mute, and unmute actions and on live remote join or leave deltas
in voice rooms the user is already joined to, never replaying on initial
snapshots, reconnects, or failed or aborted joins. The interaction owner
deduplicates events before notifying the page's audio owner, so history and
retries replay nothing. One page holds one AudioContext and plays one cue at a
time. The page checks for silence 30 seconds after a cue starts or the
context resumes. If a cue is active or a preview is pending, it checks
again after another 30 seconds. Otherwise it suspends the running context.
The next unmuted cue requests a resume and plays only if the context is ready within a
second. Disabling feedback or setting the volume to zero releases the
context. Cues play to the local output, separate from voice and share
mixers, so OS or tab capture can still include them.

Choose a short local audio file for any of the five cue groups (message,
reaction, throw, voice, or remote control) to override that group's built-in sounds. The
browser decodes the file to validate it and saves it in the origin's
preferences. A failed decode or save keeps the previous choice.

### Extension Boundaries

Ordinary friends should not need to configure permissions to share or
collaborate. Automation therefore runs as an ordinary user under the existing
site and room owners, with no Bot role, credential issuer or permission system.

| Decision | Starting point | Cost to accept beyond it |
| --- | --- | --- |
| Permissions | The same ownership and room participation for people and automation. | A demonstrated user-management need, met at its shared owner. |
| Bots and APIs | An independent ordinary identity in a separate process, using site admission, room invitations and confirmed conversation commands. | Its credential stays with the process; its configured room is a business target, not a server-enforced scope. |
| External media | Local OBS-to-App WHIP input through the shared Source, publication and P2P owners. | Remote input, other streaming protocols and unattended publishing each need their own scope. |

An automated participant keeps its own credential with its process, never
supplied by or exposed to a person's Browser session, and follows the
[channel's creation policy](./server-hosting-plan.md#guest-creation-and-the-public-demo).
Removing a private-room grant preserves authored history; a still-valid
invitation or password can admit again, for people and automation alike.
Strict account scopes, site-wide revocation and identity deletion would be
shared user-management features; the runtime does not provide them.

APIs call existing owners; they never write room databases or fabricate
confirmations. A bot cannot replace an offline room host, and personal device
and remote-input grants never pass to a bot through room administration.
In-process plugins are deferred: the
[TeamSpeak native SDK](https://github.com/teamspeak/ts3client-pluginsdk) shows
the exported API and callback boundary Piik would then have to maintain. A bot
adapter starts with one notification and one command in an explicitly
authorized room, as in [Mattermost webhooks](https://docs.mattermost.com/developers/integrate/webhooks)
and [Zulip interactive bots](https://zulip.com/help/interactive-bots-api),
without a generic webhook server or a second Markdown format. Existing
cumulative reaction counts are not ballots. The
[independent text example](../../crates/browser/examples/README.md)
uses its own identity with the shared Core signer and reply verifier.

Embedding arbitrary web tools adds identity, capability and instance-lifetime
work, as the explicit iframe/SDK boundary of
[Discord Activities](https://docs.discord.com/developers/activities/how-activities-work)
shows; shared pads, checklists and queues can begin as links or bot replies.

### Local OBS Input

The [runtime reference](../../crates/server/README.md#local-obs-input)
owns the user flow, credentials and platform scope of
[OBS WHIP output](https://obsproject.com/kb/whip-streaming-guide).
[WHIP](https://www.rfc-editor.org/rfc/rfc9725.html) owns each input resource's
setup and deletion: SDP answers return before media is ready, and the first
complete keyframe enters the same local-producer prepare/commit path as
capture. Old DELETE, ready and end callbacks retire only their own resource,
because each belongs to one producer generation. A waiting OBS permission and
a pending local capture are independent; cancelling one preserves the other
and the committed source. H264 access units and Opus RTP keep their source
clocks and Sender Reports, and an external source carries no invented capture
ceiling. No RTC fork was added.

On Linux, an extra socket binds a real local IPv4 address for senders that
omit loopback ICE candidates. In libnice 0.1.22 automatic gathering uses
`include_loopback=FALSE`, which on Linux excludes `IFF_LOOPBACK` interfaces,
and the libdatachannel 0.24.3 nice backend adds no local address, so the OBS
sender offers no loopback candidate. A kernel socket filter admits only
loopback ingress on that socket, and candidate creation fails closed if the
filter cannot be installed, so the input stays on the machine.
[libnice gathering](https://github.com/libnice/libnice/blob/0.1.22/agent/agent.c#L3681-L3698)
· [interface filter](https://github.com/libnice/libnice/blob/0.1.22/agent/interfaces.c#L506-L515)
· [libdatachannel nice backend](https://github.com/paullouisageneau/libdatachannel/blob/v0.24.3/src/impl/icetransport.cpp#L756)

## Attended Remote-Control Prototype

Desktop and mobile Browsers are controllers; the App's window or screen share
is the target. The [Captured Surface Control draft](https://w3c.github.io/mediacapture-surface-control/)
offers only limited wheel and zoom, so desktop input needs platform authority:
[Windows SendInput](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-sendinput)
is subject to process-integrity restrictions,
[macOS accessibility access](https://support.apple.com/guide/mac-help/mh43185/mac)
needs a separate grant, and Linux uses the
[RemoteDesktop Portal](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.RemoteDesktop.html)
session of the capture helper, whose combined screen/input selector opens only
when control is enabled. Controlling Android or iOS devices is a separate
platform problem. The [remote-control standard](../standards/remote-control.md)
owns authorization modes, simultaneous control and release.

Input travels on ordered WebRTC data channels along the committed media route,
with no new listener, connection or route planner. Room signaling binds an
ephemeral key to each authenticated Viewer and sends it only to the owning
source; Viewer and Host protect input and grant replies with platform AES-GCM,
so relays forward ciphertext rather than keystrokes or authority. The site
stays trusted because it distributes the keys. Keys are scoped to the
connection, kept out of diagnostics and never persisted. Direction, sequence
and channel incarnation bind packets to their current owner, so a delayed
closure from a replaced branch cannot revoke a newly approved channel. Web
Crypto needs a secure context, so ordinary HTTP viewing works without remote
input. [WebRTC data channels](https://www.rfc-editor.org/rfc/rfc8831.html) ·
[AES-GCM API](https://developer.mozilla.org/en-US/docs/Web/API/AesGcmParams)

The control password is kept only in App memory and accepts one attempt per
second per source. Site capture approval never grants input: input can operate
the whole computer, and a shared picture is not an OS input sandbox. A stalled
send queue closes the input channel without replacing the media connection, so
old actions are never replayed seconds later. No input history is persisted.

The stop shortcut is Ctrl+Alt+F10 on Windows and Control+Option+F10 on macOS
by default. Windows registers the selected key with each combination of
Shift and Win, and a conflict on any of them releases the rest and reports the
shortcut unavailable. Selectors offer F1–F11 because
[Windows reserves F12](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-registerhotkey#remarks).
On Linux the App asks the desktop's
[GlobalShortcuts portal](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.GlobalShortcuts.html)
to bind the stop action, and the desktop may ask the sharer to choose or
approve the key. The stop shortcut also returns every enabled source to Ask
each time and clears its password, so automatic modes need fresh consent; a
Viewer ending their own control ends only their grant.

Pointer motion keeps the latest absolute sample or accumulated relative
movement within a short timer and flushes before button or key transitions, so
a drag ends at its final position; batching does not wait for rendering.
Control ends when no input surface is visible or the video is paused or in
native PiP/fullscreen, and returning never restores a grant. The detached
keyboard can use the always-on-top document window, reusing the chat portal;
physical key capture and mouse lock stay with the picture.

The [reader guide](../guide/remote-control.md#control-the-picture-by-touch) owns the touch
gestures. Pinching magnifies the local picture up to 4×; zoom changes neither
capture resolution nor the route. Committed text is at
most 2 KiB of UTF-8 so it fits the existing input queue without a bulk
transfer channel; an oversized draft stays editable. Line endings and tabs map
to their physical keys, and other text passes through the platform adapter,
including Windows [Unicode input](https://learn.microsoft.com/en-us/windows/win32/api/winuser/ns-winuser-keybdinput).
Physical system keys stay subject to the local OS and Browser; even the
[Keyboard Lock API](https://developer.chrome.com/docs/capabilities/web-apis/keyboard-lock)
receives only keys the OS permits, and Ctrl+Alt+Delete is not simulated. There
is no clipboard synchronization and no game-specific touch layout, following
[Moonlight's input guide](https://github.com/moonlight-stream/moonlight-docs/wiki/Setup-Guide#keyboardmousegamepad-input-options).

### Distribution Risk

[Microsoft's software criteria](https://learn.microsoft.com/en-us/defender-xdr/criteria)
distinguish malicious behavior, unwanted software and user choice. Attended
remote control is legitimate, but input injection can invite security review
or enterprise blocking; no source gives a numerical false-positive increase for
Piik. [SmartScreen reputation](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/smartscreen-reputation)
and [Chrome download warnings](https://support.google.com/chrome/answer/6261569?hl=en)
are distinct from a malware detection, and signing does not guarantee that a
new binary avoids a warning. Remote control therefore adds no unattended
access, startup persistence, elevation or security-product bypass, and
antivirus exclusions are not its deployment model.

### Remote Co-play

[Steam Remote Play Together](https://partner.steamgames.com/doc/features/remoteplay)
lets remote participants act as local players in the Host's game. Piik keeps
one shared picture. Games that support a shared keyboard can give the Host and
a remote player separate bindings without an input driver; independent
gamepads need per-player virtual controller slots. Player count is separate
from input-device support: Team17 documents
[four local players but two sharing one keyboard in Overcooked! 2](https://www.team17.com/news/overcooked-2-faq),
and [Pummel Party's developer](https://steamcommunity.com/app/880940/discussions/0/1742226629869609303/)
assigns a physical controller separately from keyboard and mouse.

Room-wide collaboration presence uses the signaling subscription: sending the
whole roster through every encrypted input endpoint would multiply it across
the small input queues. The Host App remains the grant owner.

Simulating keys is not creating devices. `SendInput` writes to the existing
input stream; Microsoft's [Virtual HID Framework](https://learn.microsoft.com/en-us/windows-hardware/drivers/hid/virtual-hid-framework--vhf-)
still needs a HID source driver, and
[gamepad injection](https://learn.microsoft.com/en-us/uwp/api/windows.ui.input.preview.injection.inputinjector.injectgamepadinput)
needs the restricted `inputInjectionBrokered` capability. Linux can create
devices through [uinput](https://docs.kernel.org/input/uinput.html), subject to
device permissions, and macOS through `IOHIDUserDevice` with Apple's separate
[virtual HID entitlement](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.developer.hid.virtual.device).
Steam's [direct-input interface](https://partner.steamgames.com/doc/api/isteamremoteplay#BEnableRemotePlayTogetherDirectInput)
serves integrated games, not arbitrary desktop games.

[Moonlight's input implementation](https://github.com/moonlight-stream/moonlight-common-c/blob/aeba988e0a302145eff2e70fa3e11cd98ec01f5d/src/InputStream.c)
accumulates relative movement and sends the latest absolute position, and
[Sunshine's input owner](https://github.com/LizardByte/Sunshine/blob/5b2a4cfdfa643b5307906c68eb122e5a34855263/src/input.cpp)
tracks pressed keys and resets input state. Both are study-only under the
project's license policy, and their GameStream transport is not a Browser
WebRTC component.

The gamepad backend is Windows only: the App uses the pinned `vigem-rust`
client for the public ViGEmBus device interface, with up to four controllers;
other platforms report the gamepad unavailable. The Host installs the optional
driver and Piik packages no input SDK or driver binary, because
[ViGEmBus is end-of-life](https://docs.nefarius.at/projects/ViGEm/End-of-Life/)
and the drivers of the [libvirtualhid platform matrix](https://github.com/LizardByte/libvirtualhid/blob/dfff3ea8c34022c915799740806c17c0ed5c2492/docs/platform-support.md)
carry a [separate source-available license](https://github.com/LizardByte/libvirtualhid/blob/dfff3ea8c34022c915799740806c17c0ed5c2492/LICENSE.md)
that grants no free redistribution. [Parsec also uses a virtual USB driver](https://support.parsec.app/hc/en-us/articles/32381705301908-Setup-Gamepad).
When the driver has no USB read queued, an ordinary report is skipped and the
next complete Browser state repeats it; nothing sleeps or queues stale input.
Dropping the device unplugs the controller even if its final neutral report is
rejected.

The path is Browser Gamepad API, then the encrypted input route, a
Host-approved player slot and the platform backend. The Host assigns device
identity, so a guest cannot select another player's slot. The Browser
collector reads one standard-mapped controller per page at up to 60 Hz. Slot
capacity follows the backend and the game, not the room.

### Window Capture And Game Input

For window control, the captured region maps to the window's current geometry,
including movement, resizing and DPI. Suspending input on lost focus or
geometry, as the [release rules](../standards/remote-control.md#release-and-failure)
require, reduces accidental input after switching away; it is not a sandbox.
`SendInput` has no target-window parameter and shortcuts can change focus, so
selecting a window never implies that input is confined to it.

The [release rules](../standards/remote-control.md#release-and-failure) keep
a grant after a failed system input call, as in
[Sunshine's Windows input sink](https://github.com/LizardByte/Sunshine/blob/v2025.923.33222/src/platform/windows/input.cpp#L435),
where an unsuccessful call does not end the user's control session.

The Windows sink maps physical keys through
[scan codes](https://learn.microsoft.com/en-us/windows/win32/api/winuser/ns-winuser-keybdinput)
and supports relative movement through
[Pointer Lock](https://developer.mozilla.org/en-US/docs/Web/API/Pointer_Lock_API),
leaving Escape to games in ordinary pointer mode. Mouse buttons use
`mousedown/up`, because unlike
[`pointerdown/up`](https://developer.mozilla.org/en-US/docs/Web/API/Element/pointerdown_event)
they keep chords such as holding right while clicking left. Scroll keeps
magnitude and fractions across Browser wheel units, following
[Chromium's wheel mapping](https://github.com/chromium/chromium/blob/main/ui/events/blink/web_input_event_builders_win.cc)
and [Windows wheel/button semantics](https://learn.microsoft.com/en-us/windows/win32/api/winuser/ns-winuser-mouseinput).

| Timing control | Result and boundary |
| --- | --- |
| SCTP with 40 ms RTT | Ordered input about 20 ms without loss and 94 ms p95 with every twentieth packet dropped; a lost final event waited about 683 ms. Reliable release is not immediate release under loss. |
| Windows/Chrome 155 local components | Browser dispatch and AES-GCM-to-send each 0.1 ms p95 over 200 samples; ten-point bursts reached send in 5.1 ms p95, set by the batching timer, not rendering. |
| 3.0 Windows local P2P | Approval, OS click, WGC capture/encode and Browser compositor: 40.8 ms median and 53.9 ms p95 over 20 clicks on one Viewer clock, excluding scanout. |

The implementation uses WGC capture and the documented Windows input API,
without game-memory access, injected code or an input driver for keyboard and
mouse. A successful `SendInput` call proves insertion into the system input
stream, not acceptance by a game, and
[Windows marks injected keyboard events](https://learn.microsoft.com/en-us/windows/win32/api/winuser/ns-winuser-kbdllhookstruct).
[BattlEye distinguishes blocking and kicks from bans](https://www.battleye.com/support/faq/);
no evidence establishes Piik's game compatibility or a ban probability, and
virtual controller drivers are no anti-cheat exemption. Integration stays on
supported platform APIs and maintained input backends, without process
injection, protection bypass or forced background input.
