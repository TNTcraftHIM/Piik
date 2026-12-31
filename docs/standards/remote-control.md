# Remote Control

This standard owns the 3.0 grant, target and release contract for remote input
to a shared App window or screen. The [reader guide](../guide/remote-control.md)
owns usage, shortcuts and gamepad driver setup;
[interaction research](../research/room-interactions.md#remote-co-play) owns
backend rationale and measurements. Published 2.x follows its
[room access standard](https://github.com/TNTcraftHIM/Piik/blob/v2.9.0/docs/standards/rooms-access.md#remote-control).

## Authorization

Remote input belongs to one active App-owned window or screen share. On Windows
and macOS, new shares default to **Ask each time**. Viewers can request
control immediately, and the sharer decides each request. On Linux, the
sharer first enables control and completes the desktop portal prompt. Input
requires the applicable system permissions on every platform. Only the sharer
can choose **All viewers** or set a separate control password for the current
source. Neither choice takes effect automatically on a new source.

The App advertises `askBeforePermission` on the sharer's local input state
when it checks permission and registers the stop shortcut on approval.
When the field is absent, the page keeps the earlier flow and registers
a configurable stop shortcut before enabling requests.

Pending requests appear only to the sharer, including while viewing another
room. The sharer can opt to hear a cue. When the built-in Windows App window
is in the background, the system can also notify the sharer. Opening a
notification brings Piik forward to check whether the request is still
pending. It never grants control.

Viewer identity and requests use authenticated room membership. The
sharer's App binds each grant to the approved Viewer and the current share.
Encrypted input can travel only on the current authorized route. Replacing the
source clears pending requests, grants, held input and the control password.
The new source follows the platform's initial policy unless the sharer turned
control off during this share, in which case it stays off. Stopping the share,
revoking control or losing authorization immediately ends the affected grants
and releases held input, even during a route change.
Pausing the share releases held input and clears grants and pending requests.
Resuming preserves the authorization mode, including an explicit choice to keep control off.
Preparing a source replacement preserves the current source's authorization;
failed preparation or cancellation does not retire a still-active source.

## Simultaneous Control

Remote control defaults to one controller. The sharer can enable **Allow
simultaneous control** for the current source so that approved Viewers share
input through the same authorization choice. Changing this setting retires
current requests and grants without changing the authorization mode or
password; replacing the source resets it off.

One grant authorizes one Viewer to use keyboard/mouse and an optional supported
gamepad. Switching or combining input devices requires no additional approval,
and simultaneous control counts approved Viewers, not device types. Held keys
and mouse buttons belong to each grant; releasing one participant cannot release
another's still-held inputs. All approved keyboard/mouse grants contribute to the
same pointer, with no per-player mouse assignment or join-order priority.
Committed text insertion is available with one approved Viewer and pauses while
two or more grants coexist; physical key input remains available. Input belongs
to one process-wide source owner, not to several simultaneous shares.

## Release And Failure

When the selected route changes, retire the old grant, release held input,
neutralize gamepads and discard queued actions immediately. The channel
reports a continuous subscription to the source privately. For up to 30 seconds
from the first switch, the App can reuse the sharer's decision for that Viewer
on the same publication, capture and sessions. Further switches do not extend
the deadline. Once the new picture is displayed, the viewer may resume the same
intent on the registered route. The App checks consent and issues a new grant.
Neither a pending request nor a new viewer session inherits consent. Cancellation,
revocation, pause, source replacement and expiry end the wait.

Loss of signaling at the source App ends its grants, pending requests and
route waits while preserving the configured authorization mode. On reconnect,
the App retires any remaining grants before reporting participation.
Loss of signaling at the viewer also ends a pending route transfer. A relay
retains its forwarding bindings across a signaling interruption so it can
notify the surviving hop of a subsequent input lane closure after recovery.

An unavailable update retires local input and pending requests.
The input session validates control state and correlation with the current
request and grant.
[Compatibility rules](./versioning.md#extending-interfaces)
· [Input schema](../../src/client/remote-control/protocol.ts)
· [Input session tests](../../tests/remote-input.test.ts)

An individual input execution failure drops that operation and preserves the
grant. Failed key and button releases remain owned cleanup: only releases are
retried, never presses, movement or text. Missing current target geometry
suspends input until observation recovers; confirmed loss of the target's
identity retires its grants. Losing shared-window focus releases held input and
neutralizes gamepads while keeping grants suspended.

Disconnecting a gamepad neutralizes and removes only its device; ending remote
control releases every input owned by that Viewer. The sharer's stop shortcut
ends all remote input, resets each enabled source to **Ask each time**, and
clears its control password.

Optional input drivers and third-party input SDKs stay external on every
platform: Piik does not download, install or bundle them. Each approved Viewer
owns their virtual gamepad under the same grant. Driver connection and device
creation determine availability, and slot limits belong to the platform backend.
Keyboard and mouse input continue when the optional backend is unavailable.
