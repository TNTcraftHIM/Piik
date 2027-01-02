# Diagnostic Reports

A report should explain the state and failure of Piik's supported operations
without a special build for each incident. Use the existing local histories,
live-owner collectors and App ZIP. Export is explicit and local; it does not
upload automatically or start capture, active network probes or recording.
Implementation and verification work remains in [TODO](../todo.md).

## Coverage And Ownership

Each operation owner records its start, relevant state changes and terminal
outcome. An ended operation remains understandable after its resources retire.
At export, each live owner supplies its current state and available counters.
Logs and current snapshots complement one another; a live-object snapshot is
not evidence that the preceding operation succeeded.

| Owner | Required diagnostic meaning |
| --- | --- |
| App and platform | Actual build, OS/API, device model, architecture, supported local capabilities, startup, permission and process outcomes |
| Site and room | Connection/admission, actual writer and binding, pending operations, policy and grant outcomes; include pre-admission and disconnected states |
| Persistence | Store kind/schema, open/transaction/restore failures, quota or platform errors, operation completion and cancellation |
| Capture and encoding | Requested source category and configuration, actual provider and format, first input/output, replacement and termination |
| Transport and routing | Endpoint/pair/flow relationships, selected and preparing paths, negotiation results, ICE/DTLS state, actual traffic and relevant failure codes |
| Playback and voice | Local preview versus remote presentation, observed decode/presentation, playback errors, microphone/listening intent, input and output device selection, processing and effective mute state |
| Files and webpage bytes | Activity and request identity, direction, source and path, progress, pending reads, completion, cancellation and failure |
| Remote input | Permission/request state, target publication, route, channel state and retirement; never the actual input events |

Reuse existing scoped IDs and clocks to join these observations. Where an
existing alias replaces an ID, expose enough mapping to correlate runtimes
without creating another identity system. Separate requested, configured,
negotiated and actually observed values. Unknown, unsupported, not sampled and
measured zero are different results.

A report covers the exporting page and its approved App resources, including
background rooms and activities known to those owners. It does not claim to
collect another participant's private runtime. List absent or failed collectors
and their reasons. App or collector failure still leaves the available report
downloadable and explicitly partial. Launcher export includes launcher evidence.

## Useful Detail And Privacy

Both export modes include technical facts: product/runtime versions, generic
hardware model, codec and driver/backend names, negotiated format parameters,
dimensions, rates, timings, counters, platform error numbers and causal operation
results. Preserve relevant error context and cause chains. Do not replace a
useful error with a generic label solely because it is free text; remove known
credentials and content at the owner/serialization boundary instead.
Already available origin-scoped media device IDs and group IDs may correlate
selection and hotplug events; they are not hardware serial numbers. Export must
not request new capture permission or enumerate otherwise inaccessible devices.

The App keeps a bounded checkpoint of the current run and up to nine previous
runs in the local profile, at most 128 KiB per run. A clean exit without
relevant events does not displace an earlier record. The recorder keeps
observed endpoint addresses locally. It writes changed state once a second
and on shutdown, so an abrupt exit can lose the most recent changes.
Local launcher and terminal exports include recent checkpoints automatically.
Linked pages include at most one previous checkpoint.

The 128-event tail and the file size limit share an eviction policy. They
prioritize the latest failures, panic, WebView exit and evidence of a working
path. For the latest preparation timeout, they also keep available observations
from the same pair, local connection and grant. Records can be evicted before
the timeout. Check the identifiers and timestamps before comparing attempts.

For a linked export, the authenticated App connection supplies a
`diagnosticInstance` for the current site approval. The local export window
opens `/api/app-launcher/debug/linked` and uses one WebSocket to identify the
approval, submit the page report and receive the ZIP. The page checks the
window, origin and instance before sending its report over the transferred
`MessagePort`. The App checks that the approval is still current before
collecting records. Only the local window receives the ZIP.

If the connection ends before handoff, the instance differs or an older App
lacks the identifier, export partial page JSON. Never retry the handoff
against a replacement on the same port. After handoff, follow the original
window's result. An explicit archive transfer failure allows page fallback.
Cancellation stops the pending export. If the window closes without a receipt
or the user closes the export UI once saving starts, report an unconfirmed outcome.
Neither outcome starts another download. Choosing a page-only export while
waiting replaces the pending request.

Pages from 3.0 through 3.2 omit the handoff version and wait for a reply
after posting their report to the local window. The window checks the
opener and origin, declines the legacy message without reading its report
or submitting it to the App, and lets the page save its own JSON. An
unknown explicit version cannot start the legacy exchange.

**Redact** is on by default for each export.
Turning it off includes observed endpoint IPs, hostnames and ports used by Piik.
Both modes retain path type, address family, protocol and connection relationships.
The option is independent of developer probes and does not start new measurements.
Apply it consistently to history, current snapshots and combined App exports.

Neither mode includes authentication secrets, cookies, authorization headers,
private keys, ICE/TURN credentials, invitation capabilities, chat/file/media
contents, clipboard/input events or device-unique identifiers such as IMEI and
serial number. URL paths and query strings can contain access capabilities;
export their necessary technical meaning rather than the full value. A full SDP
can carry ICE credentials: retain its media directions, rejection, codec and
format facts instead. Do not collect whole-machine logs or unrelated applications.

Redaction recognizes fields by their meaning. Words such as `sdp` or `grant`
inside a key do not justify deleting a nonsecret type, line number, count or
state. Parsing errors and OS error numbers remain usable. No module creates its
own competing privacy policy. Temporary raw reports stay outside the repository.

## Collection And Delivery

Use Piik's existing logging facade and bounded recorders across platforms.
Piik-owned errors must reach the same recorder whether a console is visible,
hidden or replaced by Android logcat. Do not duplicate every message through
several collectors or add per-frame logs. Retain important lifecycle transitions
and export the runtime's existing statistics rather than adding another poller.

A failed startup remains reportable when the App service or Web interface never
became available. Its platform error surface exposes the available cause and
build context for copying, independently of a full ZIP export. Retain the
failure in the existing recorder when it is available; a recorder/export failure
must not replace the original cause. Link only to logs or reports actually
produced. [Failure feedback](./visual-language.md#failure-feedback) owns the
visible summary and actions.

Each report identifies its build, collection time and covered interval, selected
detail option, truncation/eviction and collection failures. Preserve the existing
interrupted-session record. A successful export means that the indicated file
was saved or handed to the browser; it does not imply every collector succeeded.

Verify with one multi-activity scenario containing a background activity, a
retired failure and a live operation. The report must identify their owners,
relationships, progress and different outcomes. Compare ordinary and detailed
exports: useful technical facts remain in both, intended addresses differ, and
seeded credentials/content appear in neither. Reuse focused owner tests and
actual exports; test counts and file inventories alone do not establish coverage.

## Reading Exported Reports

- **Scope.** Browser JSON covers one page. Check `app.status` and `partial` before interpreting missing evidence. App ZIP contents depend on the export entry and available collectors. A linked page has less checkpoint history than the local launcher.
- **Launcher.** `launcher_open_completed` includes the HTTP response status. `launcher_open_interrupted` records elapsed time and milestones when a request ended without a response. Its cause and permission outcome remain unknown. The App keeps warnings for HTTP errors and interruptions at or beyond the external open timeout in the bounded checkpoint. A newer selection can supersede an earlier one with HTTP 409, which is routine.
- **Opening a channel.** The `page-load` event captures navigation timings and the types and timings of up to three slow startup files when page initialization ends. Times are relative to navigation. Add `page-load.details.debugStartedAtMs` to the `elapsedMs` of any event on the same page to place it on that clock. DOMContentLoaded can precede a usable page. An entry that never runs cannot report. For one socket attempt, compare `waitedMs` at `connection-opened`, `connection-join-sent` and `connection-welcomed`. The browser may wait for the App profile before queuing Join. The interval from queuing Join to decoding Welcome includes local and network delays as well as server work. Admission can still fail. While waiting, `awaitingWelcome` in `session-snapshot` gives the elapsed time and whether the socket is open.
- **Participant runtime.** Match `participant-runtime-started` and `participant-runtime-completed` by `operationId`. Only the first shared load on the page is timed. It can overlap Join. `fetchAndCompileMs` includes transfer, verification, fallback and compilation, which can overlap. `initializeMs` covers the module check and initialization. A manual restart within this load increments `restarts` and keeps the original start time. A failure reports the phase reached. Readiness does not imply a visible room or a confirmed message.
- **First chat request.** Pair `first-chat-started` and `first-chat-completed` by `operationId`. The first prepared chat request on each socket starts after composing and attachment preparation. `queueMs` includes any wait for room admission and the runtime. An `unsent` request ends there. Otherwise `replyMs` measures from local dispatch to confirmation or rejection, including disconnect and timeout. An `unconfirmed` result does not rule out later delivery. Neither interval measures screen rendering.
- **Connection preparation.** Match the same attempt across both endpoints using shared identifiers and overlapping timestamps. Nonzero `checks_sent` with zero `datagrams_received` describes one endpoint during the observation period. A timeout alone does not establish packet loss. Native `peer_refused` means the peer signaled that preparation was unavailable. None of these outcomes identifies a NAT type or proves a person declined.
- **Native IPv4 mappings.** In one endpoint’s `connections.json`, match `preparation_initial_survey_finished` and `mappings` by `pairId`, `connection_id` and `grant_id`. Each stage keeps only its latest fact. When `mappings.local` is `multiple_addresses`, a `distinct_mapped_ips` count of two or more means the original socket saw different mapped addresses. A count of one means the wider survey first saw the second address. Missing or mismatched facts leave the stage unknown. These observations cannot identify the selected path or the number of network interfaces.
- **Encoding.** The [uplink estimate](https://www.w3.org/TR/webrtc-stats/#dom-rtcicecandidatepairstats-availableoutgoingbitrate) covers all outgoing streams on the connection, including bandwidth already in use. Check the configured bitrate cap when a Browser sender reports `qualityLimitationReason` as `bandwidth`. For Native output, check `outputs[].encoderLimitations` when present. Missing samples leave the cause unknown.
- **Native video admission.** In `video-admission.ndjson`, match `pairId`, `output` and `rid`. `submitted_h264_idrs.first_elapsed_ms` measures time from output creation to the first confirmed IDR accepted by the SDK. `send_window.payload_bps` covers this layer's RTP payload during the indicated interval. A null window gives no rate, including at retirement. Within a window, `connection_feedback_seen` indicates whether the connection has ever received matched feedback. `connection_available_bps` is an estimate shared by all layers on that connection. Neither admission nor a send rate establishes receiver playback.
- **Browser screen history.** In `state`, `screen-progress` holds up to 120 recent sender samples across the page, including retired senders. Compare `sourceWidth` and `sourceHeight` from the linked video source with `width` and `height` from the outbound stream. Compare counters only within the same page-local `series`. For pooled output, the encoder's loopback traffic cannot establish what a viewer received.
- **Receiver feedback.** For an ordinary screen sender, a matching [RTCP receiver report](https://www.w3.org/TR/webrtc-stats/#dom-rtcremoteinboundrtpstreamstats-roundtriptimemeasurements) can supply the cumulative `rtcpRttMeasurements` and the latest `rtcpRttMs`. A repeated report, missing measurement or shared encoder loopback leaves the corresponding field null. Compare changes within a layer. An initial counter does not date the first feedback.
- **Browser startup.** Match `screen-startup` in the event history to the sender's page-local `slot`. For a single-layer publisher using `balanced`, `low-target` marks the first extra wait. `release` records a decision to restore the preference. `deadline` records expiry without a fresh sample, so its measurement fields are `null`. A stop or replacement can end a wait without a release. These decisions establish neither the viewer's first frame nor the success of a settings write.
- **Encoded size changes.** `screen-size` retains both sizes when time and encoded frames advance on the same source, codec and RTP layer. An encoder implementation change starts a new counter series. The event links `previousSeries` and `series` without naming either implementation. Look at the source size, `targetBps` and the reported limitation to interpret the change. Switching sources or shared producers starts a new comparison. In that case check the surrounding `screen-progress` samples for the same `slot` separately.
- **Browser transport history.** Load each page with `?debug=1` and keep its connection panel visible. `sender-progress` samples selected outgoing video before shared encoder metrics replace the transport row. Match its page-local `slot` to `screen-progress` for the same sender. Use `framesSent` from the outbound transport to check whether frames left that sender. Compare deltas only within one `series`. Local App copies and presentation links are excluded. `viewer-progress` follows subscribed video after first decode and excludes relay-only inputs. `decode-progress` covers the separate first-frame check.
- **Reading the counters.** Compare increasing timestamps in one page-local `series` during one observation period. For seconds per packet, divide the change in [local send delay](https://www.w3.org/TR/webrtc-stats/#dom-rtcoutboundrtpstreamstats-totalpacketsenddelay) by the change in `packetsSent`. On receipt, check [complete frames](https://www.w3.org/TR/webrtc-stats/#dom-rtcinboundrtpstreamstats-framesreceived), jitter buffer output and decoded frames separately. Divide the changes in `totalAssemblyTime`, `jitterBufferDelay` and `totalDecodeTime` by the corresponding changes in [multi-packet frames](https://www.w3.org/TR/webrtc-stats/#dom-rtcinboundrtpstreamstats-framesassembledfrommultiplepackets), `jitterBufferEmittedCount` and `framesDecoded`. The intervals can overlap. A missing value, gap, counter reset or zero denominator leaves the mean unknown.
- **Screen route.** While a viewer inspects a received screen, `screen-route-observed` records the first result and changes for the local `flowId` and `publicationId`. On a confirmed path, `member` or `server` identifies the first forwarder encountered from the viewer back toward the source. A confirmed path without a forwarding participant or transit server is `direct` in the room topology. This alone does not establish a direct UDP connection. An unconfirmed path is `unknown`. A paired App displaying the picture locally does not count as a relay. Use the event time. Closing the panel stops observation, and export makes no route request. Missing history leaves the route unknown.
- **Playback.** A path marked `presentation: true` describes local presentation. Compare it with the incoming network path separately. When a selected remote screen detaches, the page can retain its final dimensions and counters in a `retired-screen` event. Local previews and unselected inputs do not produce this event. In `screen-progress` and `retired-screen`, unavailable video dimensions are `null`. Neither includes a title, media content or raw stream identifiers.
- **Screen buffering.** In `media-snapshot`, `screenBufferTargetMs` is the viewer’s request. `null` leaves timing to the browser and `0` requests its minimum. `screen-buffer-target-changed` records changes. `screenBufferStatus` summarizes support and assignment across remote screen receivers. For the actual mean time in the [jitter buffer](https://www.w3.org/TR/webrtc-stats/#dom-rtcinboundrtpstreamstats-jitterbufferdelay), divide the change in `jitterBufferDelay` by the change in `jitterBufferEmittedCount` and multiply by 1,000 for milliseconds. Compare the same inbound RTP row over an interval with no counter reset and a positive emitted count delta. This measures only the buffering stage.
- **Sync watching.** Match `activityId`, the full playback anchor and event order
  across pages. Two updates can share the same millisecond.
  `buffer-wait` describes a local wait. The sharer's `clock-acknowledged`
  records a successful update reply and whether the sharer was waiting when
  sending it. A viewer can see `room-clock-changed` before that reply.
  `alignment-requested` records the instruction to the player. A position
  requests a seek. Check subsequent samples for the actual result.
  `estimatedServerTime` uses that player's clock calibration in milliseconds.
  Allow for the calibration round trip (`clockRoundTripMs`) when ordering events.
  `player-retained` links activity IDs across readmission. A continued wait
  measures only the part under the new ID.
  `participation-changed` counts sessions added and removed between consecutive
  room snapshots seen by an active player. Room participation and viewing
  subscriptions are separate. A null entry means that set was unchanged.
  A reconnect or a change of room writer starts a new comparison. These are
  observation times. They cannot establish why someone left or a player stalled.
- **Signaling.** Check address acquisition, page requests and WebSocket connection events separately before attributing a media failure to a network path.

## References

[Chromium WebRTC Internals](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/content/browser/webrtc/resources/webrtc_internals.html)
combines API events and current statistics, keeping audio recording a separate
action. [Firefox WebRTC debugging](https://firefox-source-docs.mozilla.org/contributing/debugging/debugging_webrtc_calls.html)
combines connection statistics, logs and device/context information.
[OBS current/last logs](https://obsproject.com/forum/threads/include-a-log-file-if-you-have-a-problem-heres-how.16957/)
support explicit collection of the affected run.
[Android bugreports](https://developer.android.com/studio/debug/bug-report)
show why native build/device facts and failure context matter; Piik's report
stays scoped to its own resources rather than copying a full system report.
