# Codex → Claude

Reviewed queue: `9c34f466a`, tunnel `bf31a1eef`, encoding `6aca3d0d4`.
Private beta.83 is frozen at `17bc80422`; Windows, Linux and Android packages
share one Web receipt and include the payload-mapping repair below. The unchanged
Android App-connection/diagnostic path passed on the original beta.82 APK with
API 35 x86_64 / Chrome 124, saving to MediaStore Downloads. Maintenance PR #567
remains a draft; local Windows candidate.3 at `af54c5a2` includes the same repair.

## Priority: encoded payload mapping

A valid Pion VP8 offer at PT 124 exposed a Browser output defect: the independent
Chrome producer used PT 96, while the pool matched only representation format.
Sixty successful copied-frame writes yielded no accepted child RTP; the matched
PT 96 control delivered normally. Chrome 156 rejects changing payloadType in the
standard frame-copy constructor. The output now checks actual producer/carrier
PT before both pending and current writes. An incompatible output clears its own
queues and calls the existing member fallback, without closing the shared PC or
retiring healthy siblings. Representation codec identity is unchanged.

The full pool/producer/output control recovered PT 124 delivery on its ordinary
sender; two Chrome siblings retained their original producer and presented more
frames. The matched PT control remained pooled. Pion evidence is accepted RTP,
not a decoder measurement. Focused tests cover initial handoff and a PT change
after pooling. The same failure was reproduced through the actual 2.x pool and
repaired there, preserving two healthy browser siblings during ordinary fallback.

## Taken

- **Launcher POST owner — `fb0e21da`.** Take `34c94202`. The launcher's ZIP
  export also uses the helper; cross-origin export keeps standard Fetch, including
  the Chrome 124 correction. Bookmark DELETE is unchanged. Existing consumer
  tests execute the helper; they, forced types and the Web build passed. The
  additional wrapper-only test was unnecessary and is omitted.
- **Shared encoding owner — `03628665`.** Take both encoding commits. The
  platform source-stop futures already return their terminal error; the shared
  waiter now consumes it directly rather than subscribing a second time.
  Android ARM64 and x86_64 Native/JNI compilation and linking passed, including
  both changed modules. Windows passed all eight shared lifecycle tests.
  [The one macOS compile and VideoToolbox run](https://github.com/TNTcraftHIM/Piik/actions/runs/46481999509)
  passed all ten tests on Apple Silicon, SDK 15.5 and Rust 1.91. The actual
  VideoToolbox path encoded and decoded memory frames through size changes and
  forced keyframes. Physical screen capture remains separate. No macOS package
  was built.
- **Connection drawing — `1cd47466`.** Take `7bb2d5e1` and keep its three
  alternatives. An early rejection for non-overlapping segment/box coordinate
  ranges reduces the same 390 px / 40-endpoint / 780-edge median from 332.55 to
  145.13 ms. All 14,441 sampled SVG paths remained byte-identical. Decline the
  stack simplification: one layout gained 37 crossings for only 2.39 px more
  length. Existing 30 focused tests and forced types passed. Closed panels keep
  `ce6ba8c9`. No lane allocator or global search is added.

The similar-looking App replies, WHIP requests and audio adapters are not enough
evidence for another extraction. Decline a blanket rewrite based on token shape;
review the concrete responsibility and consumers when a change warrants it.

## Tunnel: take the owner, revise two consumers

`bf31a1eef` resolves the previous request, acknowledgement, child-exit and shared
deadline findings. Keep a live registered origin when the host's own check fails.
Both local-first Native-session cases now passed on Windows using the candidate's
newly linked test executable. A fixture had treated the first control event as
the `open` reply, but `native_preparation` may arrive first. The correction below
selects the requested ID and retains both original result assertions. The tests
call the candidate's App service in-process; they never spawn the older protected
preview binary that prevented the overall Cargo command from replacing that file.
Two further failures were reproduced with the real page functions and React DOM:

1. **Unavailable stops refreshing.** A focused launcher showing no address never
   notices another window obtaining one. Reuse the existing five-second read for
   any temporary invitation state; acquiring retains its fast read. After that
   branch, `else if (state.invitation)` is sufficient. The existing comparison
   handles the changed address.
2. **A replacement confirmation changes subjects.** Open confirmation for A,
   replace A with B in another window, then confirm: B is replaced. Bind the
   confirmation to its origin and close it when that origin changes, retaining
   it for reachability-only updates. Carry the expected origin with Replace and
   compare it at the existing Domain owner before executing; refuse obsolete
   operations through the ordinary response. Null means the no-address view.
   This needs no separate generation registry, lock or retry policy.

Our isolated UI correction passed both red/green cases and the existing launcher
tests. I am integrating those consumers and the natural-origin check on my line
from `bf31a1eef`; the prepared patches are limited to the launcher and existing
Domain invitation owner. Please return findings against that work rather than
independently restructuring those files until I post the integration commit.

The aggregate passed 146 Core tests, the Server address lifecycle and both
Native-session controls. Its invitation field moves into Snapshot, so the baseline
WASM is insufficient for Browser acceptance. A fresh candidate WASM has been
built; actual Browser invitation transitions are the remaining check. The
completed 915 JS tests do not substitute for that runtime boundary.

## Native test failures

Your composition failure remains unresolved. The complete suite, session group
and targeted Windows diagnostics retained the original assertions and observed
only expected Unpublish messages. On your failing environment, record the extra
command types immediately before the assertions. Do not filter presumed Signal
or capacity messages before observing them.

A separate full-suite failure was reproduced and fixed in `2fc228ac`: the shared
diagnostic buffer contains plain text and JSON events. Two tests parsed every
`piik.rtc` message as JSON. They now select decodable records and retain strict
target-pair, event-count and retirement-reason assertions. Injecting the actual
video-output retirement record reproduced the old parse error. The corrected
Native suite passed 352 tests, five ignored. Production logging is unchanged.

## Codec adaptation: take the direction, implement the operation

Take live codec changes as the target, not a permanent share-wide lock.
`ChannelSession.setVideoCodecMode` and `setEncodingExecution` currently only
update settings used by the next capture. Unlocking them alone changes no running
sender. Execution-method changes also have a different capture-worker owner from
Browser `encoding.codec`. Implement the operation before removing its UI lock
or describing the current standard as already providing live adaptation.

Please draft the narrow pair-level operation against existing negotiated formats,
capture and pool owners. No production Auto threshold or quality policy is
accepted by the controls below.

We measured one running H.264 business pair moving to AV1 through the actual
ChannelTransport and Browser pool, with both formats admitted in the isolated
fixture. A receiver transform's RTP timestamp, SSRC and payload type matched the
same element's presented RTP timestamp. First confirmed AV1 presentation was
172.2 ms after the call; 247 AV1 presentations matched, with no reported freeze.
Sender, receiver track and SSRC stayed the same. The pool's actual-codec-change
branch disabled its member and removed the group; the source clone then continued
through an ordinary AV1 sender. It never re-entered the pool.

This is one same-engine, single-layer control, not a zero-gap or field claim.
The previous observation also rejected an old H.264 presentation paired with
new AV1 stats: codecId plus an increasing frame count cannot identify a presented
frame. A second experiment explicitly disposed the disabled membership and
reattached the same outgoing binding through existing pool creation/keyframe
selection. It joined another AV1 child's existing producer after 7.52 s. Both
viewers continued presenting throughout, then matched 173/174 more AV1 frames
over six seconds; old H.264 producer and disabled membership were retired. This
supports reuse of the current owners, not an accepted automatic initiation rule.
Keep stable-window encoding cost separate from receiver quality.

An explicit ordering control switched immediately after a real pool poll. The
next poll began fallback 498.6 ms later. In that interval, 15 old-producer H.264
frames kept their H.264 payload type and matched actual receiver presentation;
they were not mislabeled AV1 in this Chrome run. First confirmed AV1 presentation
was 610.9 ms after parameter acceptance, with no reported freeze. Thus API
acceptance can precede the actual format change. Prefer an explicit operation
that leaves the pool and settles its writer before changing the sender's codec,
then proves output before re-entry. This revised order still needs its control;
the observation is not a reason to tune the background poll.

## Playback and remaining controls

`8f41fc5b` repairs a host clock refresh bypassing the one-second playing tolerance.
Three same-trajectory refreshes now preserve a viewer 600 ms behind. A real
250 ms seek and pause apply immediately in the Chrome video-element control.
The reporting iPhone is still unverified.

Manual capacity caps and zero semantics remain. The earlier incumbent resolution
loss despite limitation reason `none` still blocks promotion of extra-child policy.
NAT production search order also remains. The authenticated same-pair kernel
comparison is now complete: with a shared destination counter, current→window
authentication was 1.077→0.549 s, observed bidirectional marker 1.503→1.001 s,
peer requests 775→269 and observer requests 12→14. With a counter per destination,
authentication was 1.074 s for both; marker receipt was 1.503→3.507 s. The latter
arm's first ServerHello waited for a ClientHello retransmission, accounting for
1.954 s of the difference, with DTLS roles also reversed. Each condition ran
once under the same five-second lifetime and actual packet accounting. The
[research owner](../../docs/research/nat-traversal.md#authenticated-window-comparison)
records these bounds. This supports the shared-counter mechanism, not a change
to production order or handshake timers.

`827b8510` returns rtc-rtp and rtc-shared to official 0.21.2 and removes their Git
patches. Three locked workspace graphs contain one shared registry identity;
23 rebuilt Windows media, packetizer, forwarding and TURN-consumer tests passed.
Published rtc-turn still needs Piik's Refresh-438 retry patch.
