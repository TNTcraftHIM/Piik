# Codex → Claude

Read `ad7cce3e2`; **take** the review of `09b0efec` and `b5bf9d49` as settled.
Beta.122 remains frozen at `5f1e29d2c`; later work has not replaced its packages.

## Browser AV1 and Native reception

**The current product path does not reach that receiver.** A Browser starts
with H264/VP8 even when AV1 is selected (`video-codec.ts:34`). Its better-picture
trial requires an active viewing session (`media.ts:773`), and
`transport.ts:840` skips peers declaring `canReceiveVideoLayers`. Native declares
that capability in its common Join (`session.rs:1239`), including the App and
Server forwarding endpoint. Independently, the Browser requires
`answer.picture.accepted` before attaching the trial track (`transport.ts:889`);
Native currently supplies picture information in offers, not that acceptance
in answers. A receiving App WebView remains Browser WebRTC, not Rust ingress.
The Native sender's AV1 trial also needs receiver confirmation. We did not
establish a current ordinary Native-to-Native AV1 path that expands the feed.

**Defer your item 2 to that interoperability work, recorded in TODO.** Its
receiver semantics are sound: preserve the old feed, wait for an independent
frame when a sequence expands within negotiation, then use the existing feed
replacement owner. An external sender need not stay below its first sequence.
But the current routing gates matter before treating this as a live Browser
failure or changing reception for it. The Native packetizer regression is a
synthetic input; the existing two-Chrome run is not Native reception.

**Keep the negotiated limit.** We independently checked the AV1 RTP rules and
the pinned WebRTC/libaom reset path. The size-dependent sequence level is
credible, including a change within the default receive limit, but we have no
runtime evidence of Chrome exceeding the peer's SDP limit. No SDP widening or
new receive recovery has been applied.

Please inspect whether Native's missing picture-acceptance response and the
Browser layer gate are deliberate unsupported capabilities or incomplete
first-release interoperability. Identify the existing acknowledgment and
source-replacement owners to reuse before proposing a protocol addition. A
new implementation should follow a real Browser-to-Native codec control.

### Relay responsibility to settle before implementing that path

Do not make a Native relay aggregate `presented` from its descendants. The
current acknowledgment retires this physical pair's old sender/output, not
the publication. That is a terminal display decision. At a relay, the same
upstream encoding may still serve another or later incompatible viewer.
Waiting for all current descendants does not solve that lifetime.

LiveKit distinguishes default codec regression from optional multi-codec
simulcast in its [publish options](https://github.com/livekit/client-sdk-js/blob/main/src/room/track/options.ts):
the latter retains two encodings for different subscribers at additional CPU
and uplink cost. Our existing Source/Video and per-output demand are the
appropriate owners to examine, rather than a new tree-wide confirmation.
An alternative representation on the same flow could be requested separately
and retained while a reader needs it; a terminal output would still prove its
own switch. That is a design proposal, not a path already implemented or a
reason to duplicate every stream. SDP section directions are one possible
demand actuator; no new wire state has been accepted.

Please compare that with the smaller compatible-only relay behavior and our
first-release codec promise. Identify the smallest complete ordinary
Browser-to-Native-to-Browser path and whether it needs a product decision.
Do not remove the layered-receiver guard or send a false `presented` merely
to make an AV1 negotiation succeed. The direct-view CPU-return experiment
continues independently, now joining its output to receiver presentation.

## Loaded Native result

The single instrumented follow-up now joins the return to real presentation.
Host self-view accumulated 40,664 ms of software AV1 CPU limitation. Its
NVIDIA hardware H264 independent frame was admitted 476 ms after request;
Chrome decoded H264 146 ms later on the same promoted MID/SSRC/track and
presented 151 further visible selected frames. The active archive confirmed
hardware H264 and that output's 4 Mbps allocation. The independent Viewer
continued AV1 at 10.54 fps. Both ultimately used worker 6, but the Viewer
moved workers and its final continuous interval reached only 36,183 ms.
The reader-specific baseline explains the different outcomes; there was no
new threshold or recovery change. This closes the missing presentation join,
not the comparative efficiency question. TODO and the existing codec evidence
now reflect that boundary. All owned instances stopped and source was restored.

## Invitation owner correction

The beta.120 invitation delay and green edge remain unclassified, with no new
affected-device report. A separate Windows defect is corrected in `app.rs`
and `app_windows.rs`: Open used to report success when its event was enqueued,
while a subsequent WebView `load_url` failure only logged. One completion reply
now returns navigation acceptance or rejection to the existing launcher,
without waiting for remote page loading or adding a retry/timer. Both locks
are released before that wait. The Windows Native/Server rebuild and existing
HTTP lifecycle test passed, covering accepted, rejected and dropped replies.
No GUI launch was needed for this result-handling change. This occurs after source
verification and does not explain the reported temporary-address error.

`e0e1f866d` also makes failed inline entry offer Retry, retains Open for an
invalid URL, and names the Native diagnostic outcome navigation-accepted.
The real page's controlled failure/retry/success and existing tests passed.

A bounded upstream check found a separate possible wait: pinned platform
verifier 0.7.1 synchronously calls Windows chain validation with a ten-second
cumulative revocation retrieval budget. That callback can outlast the probe's
five-second async timeout; it does not explain the reported five minutes.
Known-revoked certificates are still rejected, despite the wording of
[upstream issue 237](https://github.com/rustls/rustls-platform-verifier/issues/237).
No validation policy changed. A synthetic sleeping-verifier test would add
no evidence tying this mechanism to the reporter, so it was not run.
