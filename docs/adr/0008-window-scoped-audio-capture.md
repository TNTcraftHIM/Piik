# ADR-0008: Browser Screen-Audio Scope

- Status: accepted for Browser capture and the Windows App audio paths
- Date: 2026-08-21

## Context

`getDisplayMedia({ audio: true })` may return tab, window, monitor, or system
audio depending on Browser, operating system, selected surface, and user choice.
The Web API exposes no portable proof that a returned track is isolated to one
application. Sharing a system mix can unintentionally include calls or
notifications.

Windows offers a narrower native primitive through WASAPI application loopback
for one selected process tree. The native App owns that path for selected
windows. A selected display uses loopback of the Windows default render device,
or of a render endpoint the user pins explicitly.

## Decision

1. Browser capture asks for window audio on window surfaces and system audio on
   monitor surfaces where those hints exist. The Browser picker and consent
   remain authoritative; older Browsers may ignore the hints.
2. Missing audio never blocks video-only sharing and is reported explicitly.
   Track presence does not prove its source or isolation.
3. Audio scope adds no second representation or independent clock; Host
   commentary uses the existing mixer. [Media quality](../standards/media-quality.md#screen-audio)
   owns the screen-audio sender settings.
4. Do not describe generic Browser system audio as application-isolated,
   because the Web API offers no proof of isolation. UI and documentation leave
   source scope to the Browser's actual result.
5. Windows process-tree audio for a selected window, and default-device or
   pinned-endpoint loopback for a selected display, are App capabilities.
6. Windows App screen sharing can optionally exclude one selected process tree
   through WASAPI's exclusion mode. The App offers inclusion and exclusion
   together from one Windows version check (Windows 10 2004, build 19041, the
   floor OBS also uses); the audio client is activated only when capture opens,
   so an offered mode can still fail there. Exclusion spans all render
   endpoints, not only the default playback device, and reuses source
   enumeration and the existing PCM/mixed output. Generic Browser capture and
   arbitrary unrelated process sets are not covered: the Windows
   [activation parameters](https://learn.microsoft.com/en-us/windows/win32/api/audioclientactivationparams/ns-audioclientactivationparams-audioclient_process_loopback_params)
   accept one PID and its process tree, and combining exclusion streams does
   not exclude their combined set. Excluding several unrelated processes needs
   session discovery and multi-input mixing, as in
   [win-capture-audio](https://github.com/bozbez/win-capture-audio/releases/tag/v2.2.0-beta),
   not a multi-select control. [Media quality](../standards/media-quality.md#screen-audio)
   owns selection lifetime and failure behavior.

## Consequences

Positive:

- Web capture stays on standard permission and track APIs;
- audio absence and privacy scope are represented honestly; and
- current audio quality controls do not require another media graph.

Negative:

- Browser/system combinations remain inconsistent;
- Web cannot promise per-process isolation; and
- application-audio capture on other platforms needs its own native platform
  path.

## Primary Sources

- [Screen Capture](https://www.w3.org/TR/screen-capture/)
- [Media Capture and Streams](https://www.w3.org/TR/mediacapture-streams/)
- [Windows application loopback](https://learn.microsoft.com/en-us/samples/microsoft/windows-classic-samples/applicationloopbackaudio-sample/)
- [WASAPI process-loopback activation](https://learn.microsoft.com/en-us/windows/win32/api/audioclientactivationparams/ns-audioclientactivationparams-audioclient_process_loopback_params)
- [OBS application-audio platform support](https://obsproject.com/kb/application-audio-capture-guide)
