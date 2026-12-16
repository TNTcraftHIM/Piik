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
Linked pages keep their existing limit of one previous checkpoint.

**Hide network addresses** is on by default for each export.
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
- **Connection preparation.** Match the same attempt across both endpoints using shared identifiers and overlapping timestamps. Nonzero `checks_sent` with zero `datagrams_received` describes one endpoint during the observation period. A timeout alone does not establish packet loss. Native `peer_refused` means the peer signaled that preparation was unavailable. None of these outcomes identifies a NAT type or proves a person declined.
- **Encoding.** Browser senders may report `qualityLimitationReason`. For Native output, check `outputs[].encoderLimitations` when present. A missing sample does not establish that the encoder was unrestricted.
- **Playback.** A path marked `presentation: true` describes local presentation. Compare it with the incoming network path separately.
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
