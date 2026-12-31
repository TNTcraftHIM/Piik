# Verification Status

This page states what the 3.0 evidence covers and where it stops.
Delivery readiness and published 2.x verification have separate records.
[3.0 status](./status.md#30) ·
[2.x verification](https://github.com/TNTcraftHIM/Piik/blob/v2.9.0/docs/verification-status.md)

## Current Evidence

- **Multi-page decode stall.** At `457034ee0`, 16 Chrome 160 pages shared a
  Windows PC. Eight watched a synthetic 960 × 540 picture over loopback.
  With the sender and each viewer in separate browser instances, all eight
  kept playing in the final sample. First frames took 0.98 to 7.31 seconds.
  With all pages in one instance, the first two HEVC inputs stopped showing
  new frames as other viewers joined. Each jitter buffer released more than
  440 frames over 22.5 seconds without a successful decode. Two more viewers
  failed and four waited for capacity. These runs shared hardware, used
  different routes and did not isolate the cause. In a separate eight-page
  run at `c8a550467`, both H.264 handoffs wrote a keyframe first. See
  [Browser encoding](./research/browser-local-encoding-pool.md#mechanisms-and-their-causes).

- **Channel directory upgrade.** The released 3.1.0 Windows Server created
  disposable lightweight and hosted channels. The per-room SQLite build
  opened each at the same origin and restarted. Channel, creator and room
  installation identities matched. An admitted guest read the earlier
  message and sent the next one. A revoked guest stayed out. Resetting
  the invitation invalidated the old link and the new link admitted a guest.
  Both 3.1.0 and the build at `b8201394a` rejected upgraded copies without
  changing any database. Injected write and readback failures left the
  previous file intact. A separate disposable 3.1.0 Windows App profile
  kept its channel, owner, approved site and revoked site across the upgrade.
  A new approval survived the next restart. These checks exclude power loss,
  platform capture and upgrades on other systems. [Recovery](./deployment.md#recovery)

- **Large channel recovery.** An isolated four-vCPU Linux VM ran the
  released 3.1.0 and 3.1.1 Servers with room-scoped presence, room
  standby and service forwarding off. The synthetic directory held
  12,222 identities, 5,409 offline rooms and 1,187 restorable entries.
  With 470 clients reconnecting up to 96 at a time, 100 writers rebound
  private rooms. All 470 sessions resumed and the 270 outsiders saw no
  other group's members or rooms. The 95th percentile from socket start
  to Welcome was 6.47 s on 3.1.0 and 1.55 s on 3.1.1. After a process
  restart, 470 simultaneous connections to 3.1.1 received fresh sessions
  for the same identities in 357 ms at p95. Neither 3.1.1 run recorded
  a listen overflow or a failed HTTP probe. Both exited normally.
  With the Server pinned to one CPU, the maintenance build at `233e6005a`
  also passed restart and live reconnect checks. An upgrade check rejected
  a revoked visitor's old invitation and accepted a new one.
  These loopback tests covered admission and room recovery. They exclude
  live media at this scale and public network paths.
  [Remaining load checks](./todo.md#30-maintenance)

- **Room setup under load.** A separate Windows loopback test used the
  same directory size and client mix. With 100 private rooms starting
  together, the median of three p95 times from creation through both
  participants opening the room was 3.15 s at `b8201394a` and 1.24 s with
  per-room storage. Restricting temporary lists to broadcast recipients
  reduced it to 0.85 s. With starts spread over five seconds, the latter
  two builds took 50 and 46 ms. With only five historical rooms, the
  change to recipient lists had little effect on setup and the median
  reconnect p95 rose from 178 to 201 ms across five runs. On Linux, the
  median of three p95 times from creation through both participants
  opening the room fell from 5.70 s to 1.51 s with per-room storage and
  recipient lists. That comparison used 100 simultaneous starts, the same
  directory size and the same shutdown fix on both sides.

- **Profile delivery.** With room-scoped presence and 470 connections,
  renaming one of eight readers sent eight full updates. Unrelated
  sessions went from 462 extra updates on the first edit to zero. The
  second edit, stopping and resuming reading, revocation and reconnect
  also preserved visibility.

- **Profile saves.** A Windows SQLite check used one session with
  room-scoped presence and 5, 540 or 5,409 offline rooms owned by
  someone else. Across 40 name changes per size and session type,
  p95 command time ranged from 1.01 to 1.10 ms. Each change wrote one
  user row and no room rows. With full state, median time to prepare
  the update rose from 1.4 to 21.65 microseconds in separate runs at the
  smallest and largest directories. At 5,409 rooms, the first save
  after a forced directory write failure took 7.45 ms with full state
  and 9.09 ms with a conversation session. Each recovery ran once.
  Timing excluded message encoding and network delivery.

- **Repeated room updates.** On a four-vCPU Linux VM, 64 readers shared
  a private room and 32 other sessions stayed outside. One reader stopped
  and resumed reading. Across 144 changes per group, the median total
  state payload per change was 1.36 MB with complete lists, 817 kB with
  half the clients opting in and 274 kB with all clients reusing unchanged
  lists. Median reply time went from 17.9 to 11.7 ms with all clients
  opting in. At eight readers it went from 2.3 to 2.4 ms. With 32 readers
  the mixed group's p95 was 10.7 ms against 9.1 ms for complete lists.
  The tests used both 3.1.1 and current Browser decoders and verified
  permission changes, revocation and a new socket after revocation.

- **Private room reconnects.** The large directory above ran with 470
  clients and 100 private rooms. In three waves, 12 writers, 12 guests
  and 14 outsiders disconnected and rejoined while other rooms requested
  invitations. All clients then reconnected, up to 24 at a time. With
  the Server pinned to one CPU, limiting presence updates to affected
  users reduced the median of three reconnect p95s from 603 to 47 ms.
  The median of the slowest invitation in each run fell from 482 to 65 ms.
  Both builds sampled pending payloads after multi-recipient dispatches.
  The samples include writes in flight and can miss peaks. No HTTP probe
  failed or listen queue overflowed. All 270 outsiders remained isolated.
  This test exercised signaling and room writers without live media.

- **Calls during recovery.** Two Chrome 160 profiles exchanged synthetic
  voice and a 640×360 canvas while another 470 clients occupied the same
  single-CPU Server. In four runs the room writer lost signaling twice.
  Both sides exchanged messages after recovery, audio energy rose in both
  directions and the viewer decoded more frames without another click.
  A separate restart gave both clients new sessions. The viewer arrived
  first and the writer delayed registration another 2.3 seconds. The
  Browser kept the selection until the room returned. Voice, viewing and
  chat resumed. With the writer held past the timeout, the microphone
  stopped and the late room did not reopen the picture.

  The 3.1.1 Browser (`4d33271b5`) recovered voice and video after two
  writer disconnects on Server `357ed209a`. In the reverse pairing and
  with both sides at `357ed209a`, the viewer lost signaling again after
  a Server restart while still waiting for the writer to register. The
  viewer kept the room selected and recovered two-way voice and screen
  playback when the writer returned in time. The mixed versions ran with
  36 other clients and the matching builds with 470. In the reverse
  pairing, the viewer reloaded once after a local asset request failed.
  These local checks show recovery, without measuring uninterrupted playback.

- **Pinned windows.** With WebView2 159.0.4402.78 on Windows, all 33 empty
  points of the pinned panel followed both background colors in the
  packaged App at `aea60d258`. None changed at `b1c3b4055`. Message text
  kept its color at 0%, 1%, 80% and 100% backing opacity in dark mode and
  in light mode with GPU acceleration disabled. `WindowFromPoint` found
  the panel in preview and the window behind it when pinned. With a
  simulated microphone, focus stayed in the active panel after joining
  and leaving. The [desktop check](./todo.md#non-blocking-interface-refinement)
  still needs physical clicks, microphone input and a readability check
  over other applications.

- **Concurrent screen recovery.** In a local Core simulation, a source
  served 40 viewers with decoded pictures and 40 waiting for their first
  frame. The test acknowledged newly opened connections after 100 ms and
  marked the resulting pictures decoded. With 40 eligible relays, one
  output each and no standby, the first batch restored 40 viewers, up from
  one at `6e03f4c55`. The 40 working inputs kept their identities. Five
  seconds after the first deadline both versions had recovered all viewers.
  The distributed paths kept 120 connections instead of 81, including 40
  original direct connections no longer carrying video. Across 360 cases varying relay count,
  capacity, standby and endpoint order, first-batch coverage improved in
  132 and stayed equal in 228. These are route decisions with simulated
  confirmations. They do not measure network latency or decoded video quality.

- **First WebRTC connection.** On one Windows machine, Chrome 160 spent
  826–836 ms in its first PeerConnection constructor. With
  [asynchronous standby preparation](./research/channel-network-design.md#one-owner-for-actual-connections),
  the constructor took 1.4–2.1 ms. Six isolated two-browser runs covered
  direct invitations, pasting a link, early offers, voice during a screen
  share and chat after stopping. Three runs had another 470 simulated
  connections. The viewer's first frame reached the compositor 293–342 ms
  after clicking Watch. Only the two browsers sent synthetic media.
  Constructor time excludes the capability query, which ran concurrently.
  Separate Edge 159 and Firefox 155 pairs also carried simultaneous
  voice and screen video. The Windows WebKit 26.6 test environment
  lacked WebRTC and covered room entry and two-way chat only. Chrome
  kept chat usable with missing, rejected and unresponsive queries.
  These results do not establish timing on other browsers or networks.

- **Forwarded HTTP requests.** A Windows loopback test finished writing an
  HTTP/1.1 GET and kept reading the response. Before the channel listener
  accepted half-close, none of 80 script and stylesheet requests reached
  the response headers. With the change at `8c4685146`, all 80 returned
  the complete Brotli files, both with and without `Connection: close`.
  The App control listener still cancels a disconnected request. The
  [public tunnel observations](./research/cross-platform-client-runtime.md#localhostrun-probe)
  cover a separate network path.

- **Local WHIP restart.** On Windows, FFmpeg supplied synthetic 640×360
  H264 at 24 fps and Opus to the App. The changes at `b25bb87d7` let the
  first independent picture start before the first usable sender report.
  The viewer changed rooms during a pause in input and returned after
  the sender restarted. Chrome 160 resumed without another click and
  decoded 217 and 213 frames across the two samples, with advancing audio
  and zero reported freezes. Dismissing the waiting picture instead kept
  the viewer unsubscribed. This loopback run does not resolve the 4K
  hardware-encoder case below.

- **Concurrent first media offers.** Two Chrome 160 sessions on the Demo
  held their first voice and silent screen offers until both were pending.
  Audio energy and rendered frames then grew on the original connection.
  This used synthetic sources with the screen mixer unavailable. Local
  Browser tests covered Chrome 160 and Firefox 155 in both roles and a
  3.0.1 Chrome responder. An older initiator can still leave extension
  IDs in conflict. On Windows at `63e757ebd`, Firefox 155 and the Native
  transport each initiated a loopback connection. On each connection,
  their first media offers crossed. Firefox rendered Native VP8 video
  while Native received Opus from Firefox. With the roles reversed,
  Firefox received Opus while Native received VP8. All four combinations
  passed twice, including a data echo before and after renegotiation.
  The Firefox and Chrome checks measured Native RTP receipt only. Native
  decoding and physical capture remain unverified in these tests.
  [Open checks](./todo.md#30-maintenance)

- **Launcher read authority.** At `c5a34298c`, the rebuilt Windows App rejects
  launcher state and bookmark reads without same-origin browser request metadata.
  Two focused HTTP lifecycle controls passed. Stock Chrome 160's normal launcher
  supplied that metadata automatically and read, saved and reloaded a generated
  bookmark. That first runtime check used the updated App with the verified
  beta.148 Web. The matched beta.149 package subsequently passed normal reads
  in stock Chrome 160 and Android WebView 124; direct reads without that context
  returned 403. The media reader, CDN, proxy and local-media
  source policies were unchanged. This checks browser request context, not local
  process authentication.

- **Diagnostic lifecycle.** The matched beta.148 App and page retained Native
  incoming and outgoing audio/video statistics and their original flow,
  publication, pair and connection identities after ordinary Stop watching
  while the pair remained live. A same-profile App restart/export preserved
  those records and sequence numbers. A second control used two independent
  App profiles and Native sessions: an owned animated window reached the
  receiving App and its page. Both ends retained the same publication, flow
  and pair, with distinct local connection identities. The receiver's two H264
  layers recorded 1,077 and 907 packets; its downstream assignment matched the
  Native input flow, and frame callbacks plus the screenshot confirmed a picture.
  Browser receive statistics remained separate from Native transport
  measurements. Independent frame callbacks and the rendered picture established
  presentation; unavailable audio decode counts remained distinct from measured
  zero video drops. The earlier beta.147 control also retained a failed invitation
  attempt. These same-machine controls used ordinary ICE and produced no
  preparation grants. Preparation-grant recovery, audible output and independent
  network handoff remain unverified.
  A separate Firefox 151 report exposed a missing ordinary ICE RTT: its codec
  and explicitly selected candidate pair share a transport ID, but the report
  omits the transport object. `ffc7cad3e` retains that selected-path measurement;
  the real report shape reproduced the omission before the correction. No
  available bitrate was supplied by that report, and sender admission was not
  changed.

- **Direct recovery during server forwarding.** Core controls at `d0cab93b2`
  keep fallback playback selected through repeated direct-pair failures and
  promote a later success only after receiver proof. They also cover overlapping
  screen subscriptions and retirement when the recovery demand ends.
  The affected Core library and service-transit tests were rebuilt.
  The matched beta.148 Linux package retained Server playback during an
  actual Browser direct-pair failure under a controlled UDP filter. After its
  removal, the first direct media trial decoded but remained below the playing
  picture's quality and expired. A later trial reused that connected pair with
  a fresh flow and received `SwitchReady`; both endpoints then retired their old
  Server flows. The selected 640×360 picture continued advancing, with visible
  composed output and no reported freeze/pause in the final sample. This
  establishes live RTC retry, repeated media trials and completed handoff in
  the local control. Independent networks and shared-pair concurrent demand
  remain unverified by this run.

- **Oversized H264 delivery.** At `9a42050ff`, two Windows Apps and stock
  Chrome 160 replayed the 2,786,375-byte H264 input through the real OBS/WHIP
  entry. The App-to-App flow retained the original H264; the App's own WebView
  and independent Chrome received separately derived compatible output.
  Runtime encoding records and matching flow identities establish those paths.
  Actual presentation progressed for 77 and 81 seconds respectively while
  independent Opus continued on the same SSRC. Maximum presentation gaps were
  3.05 and 2.83 seconds. This loopback control establishes compatible delivery,
  not stable 60 fps, physical capture performance or WAN recovery. It does not
  resolve the separate reported OBS cadence issue.
  [Input and receive boundary](./research/webrtc-encoder-pool.md#large-h264-reassembly)

- **External-input bandwidth discovery.** At `ff024aca8`, Windows Native Driver
  controls retained exploratory demand for an admitted conversion without
  source settings, while its encoder grant remained finite and the original
  sibling retained its minimum. Pause, mute, rejection and retirement withdrew
  that demand. Separate public-API RTC controls exercised the pinned SDK's
  pacer and feedback across quiet traffic and resumed media on a simulated
  link. These establish the demand wiring and SDK recovery, not real OBS
  conversion cadence or independent-network performance.
  The SDK pinned at `e82d56269` also consumes expired probe deadlines instead
  of returning the same past instant. Fixed-clock and public RTC controls
  cover useful future probes, quiet-to-active recovery and exponential
  continuation after periodic ALR feedback. This does not identify the cause
  of the separate OBS presentation gaps.
  [SDK provenance](../crates/native/README.md#rtc-dependency)

- **Media clock at startup.** With [str0m `18a3671e`](https://github.com/TNTcraftHIM/str0m/commit/18a3671eec07886f1fc415b09da80d77419fa969),
  two negotiated SDK endpoints exchanged RR/SDES before the first Opus packet
  and clocked sender reports afterward. The same public-API test failed on
  `3449ec4b`. Windows Native checks passed for burst video with synchronized
  audio, keyframe feedback and clock continuity through a warm route switch.
  The earlier Chrome timestamp warnings omitted the SSRC, so their source and
  any connection to the OBS decoder rejection remain unconfirmed.

- **Windows capture cadence.** Two local beta.150 Apps delivered the selected
  animated window to Chrome 160. In 20.0 s the test window repainted 427 times
  and the viewer presented 77 frames. The sender recorded 90 Windows Graphics
  Capture callbacks and 90 raw frames in 24.3 s including setup. A beta.149
  control behaved similarly. Outside Piik the same API delivered 38 frames in
  10 s for both 214 WinForms paints and 298 independent D3D11 presentations.
  This isolates a slow capture source on this machine. Both local Apps showed
  no UDP send refusal. Neither this control nor zero browser drops establishes
  smooth delivery on other devices.

- **Windows to Android screen share.** Matched beta.139 reports show 48 freezes
  totalling 108.298 s. The final Native receive sample showed 40% and 56% video
  loss on the two H264 layers and 69% audio loss. The local presentation hop
  recorded zero lost packets. Windows recorded repeated WSAEWOULDBLOCK on the
  selected path with both address families, starting before the first family
  change. Send failures count operations, not unique dropped packets. On Windows
  loopback, simultaneous 8192-byte sends to a draining receiver reproduced the
  error with a 64 KiB send buffer. Both 256 KiB and 2 MiB avoided it. Ordinary
  1200-byte loopback sends did not reproduce it. This supports a burst mitigation
  but leaves sustained field performance open.

- **Real OBS cadence.** The reported prolonged freezes remain unresolved.
  In the `53024bec5` Windows package, OBS NVENC H264 High streamed the same
  generated 4K30 motion to a local Chrome 160 D3D11 viewer. In two roughly
  19-second CQP29 samples, Chrome rejected four and two delta frames and
  presentation callback gaps reached 2.67 and 2.59 seconds. The second
  sample's Reader queued 18 pictures after a 1,740,978-byte picture. Chrome
  rejected a delta at 15.059 s. The queue was empty by 15.402 s; received
  pictures reached 480 but the decoded count stayed 356 through 17.028 s.
  The 8 Mbps CBR control had no decoder error and a 375 ms maximum gap.
  All three runs used trusted clicks, zero B-frames and zero reported OBS
  skips. Different encoder outputs do not isolate timing from content.
  `2e5761049` separately rejects a partial IDR after loss of its first slice.
  Nothing in these runs establishes that such a loss caused the gaps.

  Trusted-click controls on unchanged beta.149 used actual OBS/NVENC High
  4K30 CQP29 and visible generated motion. Ordinary forwarding had one decoder
  error and a 1,363.6 ms maximum callback gap in the 20-second window. A serial
  Constrained-Baseline-only receiver used actual NVIDIA H264 MFT derivation at
  3840×2160 but still had one error and a 580.3 ms gap. The shorter maximum
  does not establish stable conversion; there is no automatic conversion policy.
  A CBR 8 Mbps control had no decoder errors and no OBS skips, but a 604.2 ms
  callback gap. It does not close the original approximately 8 Mbps field report.
  These controls ran after the dedicated Linux VM exited; the protected
  background VM remained and transient host work was recorded.

  An isolated observer on Native base `c1d6470cb`, with the unchanged beta.149
  Web and SDK `3449ec4b5c8e559482159513450c47b5830be8b8`, joined all 532
  selected primary AUs across complete source publication, Reader receipt,
  transport acceptance and successful UDP submission, with no omitted records.
  The first seven AUs covered 200 ms of RTP time but were published in 0.200 ms.
  This locates initial bunching by source publication, not its earlier cause.
  The 1,738,062-byte key AU took 1,089.542 ms from transport acceptance to its
  final UDP marker. The next AU waited outside the input queue after being read;
  later published AUs waited to be read. Fourteen overdue deltas covering
  466.667 ms of media time submitted their markers in 22.583 ms after the large
  AU's marker; Chrome returned -1 for the last delta. This rejection preceded
  the first displayed picture. Visible motion then progressed for 435 callbacks
  with a maximum gap of 213.7 ms.

  The same run sampled stock Browser statistics at 50 ms. Distinct early
  received/emitted/decoded frame counts advanced from 0/0/0 to 29/11/0 and
  43/15/0. Received-frame accounting led jitter-buffer emission and decoding,
  but these cached aggregates do not identify the first internal rejection.
  Native spans share one monotonic clock; Browser association uses RTP identity.
  UDP success is kernel acceptance, not wire departure. The temporary observer
  remains outside product source.

  A subsequent 4K30 High CQP29 control at `5f05dfd09` traced 42,743
  sequential video datagrams into 1,299 complete AUs. Six deltas covering
  200 ms of video arrived within 6 ms after a large IDR. Median assembly
  took 3.51 ms. The first outgoing IDR occupied about 2 s of pacing. These
  observations distinguish a burst already present at ingress from subsequent
  send delay. The first seven deltas were published ahead of the initial IDR,
  but the first frame that reader took was a later IDR. A separate source
  handoff control did deliver a staged keyframe after an intervening delta
  had been missed. At `21c73b1c5` the reader instead waited for and requested
  an independent frame. This does not measure OBS response time or resolve
  the sustained freezes.

  In a Native VP8 loopback control at `067c4ea36`, a complete keyframe
  superseded the unread queue while the next delta was already packetized
  and awaiting SDK admission. The delta was still admitted first. This
  measures sender ordering only. The earlier 14-delta burst had no such
  replacement keyframe. Backpressure alone does not identify a disposable
  picture.

  Earlier exact-RTP controls likewise located 14–16-AU batches at successful
  UDP submission before receiver decode. Pinned Chrome 160 analysis attributes
  two already-playing delta failures to NeedKeyFrame after Blink pending-buffer
  overflow, excluding missing-frame input, color reinitialization and adapter
  replacement for those episodes. Generic backed-up warnings mean decoded
  images have lost their RTP metadata; they do not measure hardware queue
  occupancy. The triggering AU and D3D credits were not observed, and that
  active-playback diagnosis is not automatically the cause of the later
  startup error. Chrome's internal queue sizes do not establish a sender cap.

  The earlier 40 ms versus 5 ms SDK pacing comparison retained decoder errors
  in both arms and used synthetic clicks with a paused Viewer. It cannot
  establish ordinary-playback efficacy. Trusted activation subsequently
  restored visible playback without a product change; the SDK retains its
  existing 40 ms policy. Neither new pacing nor HRD configuration is adopted.
  [Receive boundary and encoder recovery](./research/webrtc-encoder-pool.md#large-h264-reassembly)

- **Invitation address lifecycle.** The matched beta.141 App and page passed
  initial acquisition, simulated HTTP 429 with a retry countdown, cancellation,
  manual reacquisition and publication in the same room invitation. Cancellation
  kept the local channel online and prevented another child after the old retry
  time. The management entry opened that channel's local App page. A local helper
  substitute produced these outcomes; the check made no provider allocation and
  does not identify Cloudflare's limiting policy.

- **Browser relay codec selection.** On Android Chrome 124, the actual Browser
  transport rejected a relay sender when it expanded a successful VP8 preflight
  back to include incompatible H264 capabilities. Keeping the relay's selected
  codec connected both peers and decoded VP8 with repair formats negotiated.
  The earlier two-viewer AV1-to-H264 observation followed this failed relay and
  a new direct flow; it was not software-overload return. Publishers retain
  their live format changes. This control covers the Browser relay boundary,
  not Android's Native shared-encoder handoff.

- **Required-server H264 control.** A two-minute beta.129 local control carried
  a Browser's generated picture through the required Linux Server to another
  Browser. Two initial freezes totalled 875 ms; subsequent playback continued
  through two SSRC-zero warnings without another freeze. The largest Server
  egress gap overlapped startup. The representation settled at 720p and 540p,
  so this does not resolve the reported periodic freezes at 1080p60 over WAN.
  A separate wire control matched 24 startup warnings to outgoing PLI requests
  that the publisher received. The [pinned SDK](https://github.com/TNTcraftHIM/str0m/blob/347912249f7e9f051255699ea28acd85ca6c6c19/src/rtp/srtp.rs#L464-L483)
  emits this warning while protecting outbound RTCP, not while rejecting an inbound packet. That control
  also settled below 1080p60; the field freeze remains unresolved.

- **Windows x64 upgrade.** With Chrome 160, beta.154 at `8bcf15adc` reopened
  a private room created with beta.150. The creator, access policy and grant
  remained unchanged. A new message persisted and the App exited cleanly.
  This check covers the Windows review package only.
- **Windows core review.** The beta.151 archive at `4941a3bfa` reopened a
  private beta.150 room on the same App and channel ports. In two Chrome 160
  profiles, the creator and admitted guest retained the original room, password
  policy, grant and message. The guest read the next message at sequence 2.
  Both versions exited normally. This covers a same-format Windows upgrade,
  not a migration or cross-platform release.
- **Matched internal packages.** Windows x64 App, Linux x64 Server and Android
  beta.150 packages share revision `36e42e875` and one Web bundle. Final-package
  checks covered Windows startup and resource identity, Linux startup, health,
  served resources and normal exit, and Android startup, App link, room creation,
  message submission, the same message after WebView reload, and normal stop on
  API 35 x86_64 with WebView 124. Android's normal save dialog wrote a diagnostic
  ZIP to Downloads; the saved file contained both App and page records with
  matching revisions and no collector errors. Its notification reached
  "Piik is ready" and Stop joined the runtime. The earlier beta.148 synthetic
  startup failure exposed copyable cause
  and build details; restoring the test path and selecting Restart returned to
  Ready. ARM64 passed package checks only.
  Windows reopened beta.149 data with the same ports and browser profiles.
  The room identifier, creator, password policy, guest authorization and first
  message survived. The returning guest read the old and new messages.
  A beta.149 launcher tab in Chrome 160 stayed open across replacement with
  beta.150 on the same port. On focus the existing page read the new version,
  saved a default nickname and the new App retained it across another restart.
  The Linux x64 Server archives from beta.149 and beta.150 ran in turn on the
  same data directory. The channel, owner, three room IDs and creators, and
  private room policy survived. An admitted guest returned without a password,
  read the identical first message and committed the second. A revoked guest
  and a stranger could not browse; a new guest could enter with the password.
  Both upgrades used the current storage format. Neither checks a database
  downgrade or migration from a different format.
  The package checks do not extend the focused traversal and SDK controls above
  into independent-network or real OBS field acceptance. Earlier media controls
  retain their stated revisions and scope below.
  The beta.144 final-package checks
  covered Windows startup and resource identity, Linux startup, health, served
  resources and normal exit, and Android startup, App link, committed conversation
  and the same message and history after page reload. Android used API 35 x86_64
  and WebView 124; ARM64 passed package checks only. With generated moving
  content and Chrome 124 visible together, the same selected AV1 output joined
  the software encoder already used by the App's own page. Its track stayed
  unchanged and decoding and presentation continued. Normal Stop sharing
  released MediaProjection. Reader regressions cover acknowledgment before,
  during and after the authorized handoff, plus distinct optional-trial failure
  and promoted-reader recovery. Independent two-viewer continuation and
  sustained CPU-overload return were not exercised in this package control.
  The earlier beta.142 package also passed launcher diagnostic export and
  independent Browser history reading. Its mid-stream keyframe control used
  that package's source with a diagnostic version label, as recorded
  [below](#windows-and-android).
  Earlier beta.141 package checks
  covered App startup, linked local hosting, room creation and diagnostic export,
  plus the Server's owner entry and room browsing. Android used API 35 x86_64;
  an initial renderer exit recovered within the same App process before those
  checks completed. Concurrent low-memory logs do not establish its cause.
  ARM64 passed package verification, not a physical-device run.
  In the unchanged combined media/file fixture,
  the Android App's system-selected synthetic screen reached an independent
  Windows viewer and decoded continuously. A downloaded file matched its source.
  With the uploader's App fully stopped and the Server-owned room still online,
  a fresh recipient could not download the original; the Android recipient
  could still open its saved copy. Reopening the uploader's same profile restored
  download with the same bytes. Android runtime coverage used an x86_64 emulator;
  ARM64 passed package checks, not a physical-device run.
  The final invitation-only change reused that unchanged media/file evidence.
  Actual App registration made the invitation copyable in about 4.5 seconds;
  two independent servers reached its document and health endpoint over verified
  TLS while the host's later local check failed. Address replacement retired the
  old provider and preserved the local room, but the next provider allocation
  returned HTTP 429. Successful replacement used the unchanged earlier provider
  flow. These HTTP checks do not establish remote Browser admission or media.
- **Independent Native shares.** Two owned Windows test windows delivered
  simultaneous H.264 pictures to an independent Browser. Replacing, cancelling
  a replacement and stopping one publication preserved the other's capture and
  receiver identity while decoded frames continued. The picker was restricted
  to those generated windows, and sound was disabled. Physical sound remains open.
- **Original-page selection and watching.** Two isolated Windows Apps played
  independent activities from local silent videos. Stopping one preserved the
  other's page and Native windows. Document navigation, popup selection and
  consecutive source replacements retained viewing intent; the Viewer could
  choose each new page's player without leaving and rejoining. When choosing
  another player on the same page, the existing player continued decoding until
  confirmation, then its window retired and the selected player decoded.
  Closing the Viewer's window ended only its subscription; the Host continued
  playing. Host Stop retired the activity and its window group, and a separate
  new share required another Watch action. These controls forwarded no media
  bytes. The final selection checks used the updated Web with the frozen Native
  executable. Stage focus and acknowledged page-focus commands were observed,
  not sustained foreground-window focus. Physical sound and reporting-site
  acceptance remain open.
- **Relayed webpage source replacement.** The updated Browser transport and the
  frozen Windows Native executable passed source replacement through two actual
  App windows. The source fixture rejected direct reads, so both videos used
  peer byte delivery. On the passive receiver, the same connected pair lost
  and regained its room grant during replacement. The next video received
  bytes and presented decoded frames without another Watch action, refresh or
  manually replayed event. Replacement retired the first provider and its reads;
  explicit Stop retired the second provider, activity, subscriptions and byte
  plan. Both App processes exited normally.
- **Version pairing.** Same-source SDK and Linux Server artifacts built as 3.0
  and 3.1 passed both pairing directions through real admission, chat
  and orderly leave. The packaged Node SDK from `eac6de89c`, installed
  outside the source tree, also created a room on the Windows Server from
  `067c4ea36`, confirmed a message, reconnected, read the same message and
  confirmed the next one. Both were unpublished 3.0 candidates.
  The standalone Server rejected a different major without
  consuming the launch ticket. Packaged Linux and Windows Sites connected to
  the App of the adjacent build, in both directions, through real Browser
  discovery, launcher approval and authenticated control. On Linux a newer App
  reopened the older App's data and a fresh Browser reused the saved site
  grant. On Windows the check continued through room creation and a fresh
  invitee reading chat history. Independent Windows App and Web builds also
  passed both directions through window capture, Viewer playback and explicit
  Stop against the baseline Domain. These used headless Apps and local origins.
  Published Windows v2.0.0 and v2.9.0 Apps and their bundled pages were also
  paired with beta.150 in both directions. All four cases received the opposing
  App's actual discovery response and refused pairing before approval or control.
  The 3.0 page identified the older App and offered upgrade guidance. The old
  pages rejected the new discovery shape with their generic retry/download
  message; they did not display a connected App. These checks cover local App
  discovery, not cross-major room or media interoperability.
  Repeat the relevant controls on the final public baseline when the owning
  contracts change. [Open work](./todo.md#30-maintenance)
- **Separate major-version startup.** The beta.141 Linux archive refused a 2.x
  setting before creating its data directory and refused a synthetic
  `rooms.sqlite` without changing that directory or file. A non-root instance
  started with the service example's working directory, environment and umask,
  using separate loopback TCP/UDP ports and fresh data while the old default
  ports were occupied. SIGTERM exited normally and released its listeners.
  The unchanged beta.142 archive subsequently passed an isolated Debian 13 /
  systemd 257 service run with the example's sandboxing, private writable state,
  restart and normal stop. Restart retained the database file; this check did
  not exercise semantic room-history recovery. Temporary resources were removed,
  and production processes, proxy and firewall configuration were unchanged.
  Public proxy integration and cutover remain open.
- **Capture during a site outage.** An owned Windows test window kept its capture
  through a site-session outage. After the Domain returned, the Host reused the
  selected window and a fresh Viewer subscription received frames. Local Stop
  worked while the Domain was unavailable and prevented revival after reconnect.
  A separate Windows control interrupted only the Native endpoint's signaling
  for forty seconds while the other endpoints stayed admitted. The selected
  Viewer continued receiving frames on the same publication and pair, without
  another Watch action. Local Stop during a second interruption ended the source
  and did not republish it on resume. Browser negotiation controls also covered
  offer collision and recovery after a lost answer and its trickle candidates.
  Denied rejoin and retired-control cleanup have controlled lifecycle coverage.
  A Native asymmetric-loss regression received the old input lane's closure,
  retained the media peer and output IDs, and required explicit approval for
  a new grant after recovery. It covers Native as the channel opener; the
  opposite role was reviewed in code. Browser adapter regressions with RTC
  doubles cover both channel openers, including a replacement arriving before
  local reconnection. The beta.120 field trigger remains open.
  Physical microphone/camera and other desktop-platform acceptance remain open.
- **Windows App window.** Isolated WebView2 runs verified window and process
  retirement, the local remote-control stop shortcut, release of held input,
  and media readiness loss and restoration with a synthetic video loaded
  through the real HTTP webpage entry. [Windows CI](https://github.com/TNTcraftHIM/Piik/actions/runs/45987669686/job/140467319818)
  A real original-page WebView2 child
  mounted under the shared room controls: More and playback popovers detached
  and restored it, both theme changes reached the caption document, and the
  lifecycle, source selection, system-menu maximize/restore and stop-control
  checks passed. [Windows Native acceptance](https://github.com/TNTcraftHIM/Piik/actions/runs/46357847260/job/141646016293)
  Review builds opened WebView2, created a room and decoded a
  synthetic screen from an independent Browser on loopback, released the
  observed WebView processes and listeners on main-window closure, and
  exercised single-use owner entry through WebView and an external Browser,
  storage-denied same-page reconnection and narrow-window controls. This
  verifies functional transitions on a hosted desktop, not composed pixels or
  the reported physical-device latency.
  The packaged beta.102 Windows shell also approved an owned public HTTPS site
  through its normal launcher activation URL and reached the selected App's
  health/control connection without refreshing the page. A fresh standalone
  Chrome profile passed the same public-origin flow with the supported explicit
  App-port hint: first local-network permission, exact-origin site approval and
  authenticated control reached the matching isolated beta.102 process without
  a reload. This does not cover choosing among concurrent Apps without a port hint.
- **Room access and data.** On Alpine x64 the packaged Server accepted signed
  chat after the creator left, restored the invitee's grant and history on
  restart and hid the room from a stranger. On loopback, the Server applied the
  public Demo policy to a guest-created room: fresh visitors saw only public
  rooms, while the invite recipient entered and sent chat. Deployed Demo
  acceptance remains open. Browser, App and Server controls covered offline
  identities, unread state, history paging, mentions, replies, thumbnail access
  with an offline holder, media clearing, archive restoration and
  invalid-archive rejection. Restart controls covered saved identity, room and
  history recovery with SQLite and IndexedDB, and the Windows App retained
  local site preferences and exact-origin approvals. Archive controls restored
  a retired room in a distinct Browser profile with management access, restored
  cleared text and an image from a real IndexedDB archive, preserved intended
  credentials and room access on restore, and assigned fresh ownership on room
  copy. Linux amd64 Compose covered archive rejection, restoration and volume
  recreation. On Windows, image upload, thumbnail decoding and restoration from
  history survived a Browser refresh, a file download could be cancelled and
  retried with matching saved bytes, and a fresh Browser kept the file metadata
  and showed its unavailability after all holders withdrew. All of these used
  synthetic local accounts and files.
  The packaged Windows App kept a refused room installation offline and
  distinguished cancelled restoration from locally restored data whose hosting
  the site had not confirmed. A controlled site-checkpoint failure preserved the
  restored Native history and the site's previously accepted installation.
  The current creator recovery guidance was also verified in a real Browser.
  [Room data](./research/channel-storage-and-identity.md) · [Field checks](./todo.md#now)
- **Concurrent activities.** Local Browser and App controls covered source
  replacement and cancellation with the viewer still receiving, voice and drafts
  across layout changes, and file transfer with decoded picture and voice on the
  same relay. Saved bytes matched the source. Cancellation released the temporary
  file and retry succeeded. The Browser transfer exceeded 16 MiB. The 256 MiB
  result used a WASM range-buffer control. Device storage determines writable
  capacity. [Relay workload](./research/network-lab.md#file-forwarding-during-a-room-call)
  Generated-file controls through real Browser DataChannels and slow OPFS writes
  covered direct and relayed delivery. Saved hashes matched; cancellation
  discarded late chunks without further writes or a completed-file result.
  Adjacent-range coalescing reduced source reads but showed no consistent
  timing benefit, so concurrent range delivery remains unchanged.
  Windows WebView retained picture-in-picture across a source replacement.
  Closing its system window kept the viewer joined, and the next source played
  inside the page without reopening picture-in-picture.
  Local forwarding controls preserved room-writer and chat operation
  while applying the configured media and file policy. Browser and Native
  controls also withdrew third-party media and bytes during signaling loss,
  preserved own publications, and deferred new assignments until Welcome.
  Separate real RTC controls closed only an established bulk channel. Browser
  recovered the same waiting byte read without another room projection; Native
  reopened that lane while retaining the control channel and video track/SSRC.
  With a deliberately reduced negotiated SCTP message limit, a Native write
  failure settled only the rejected byte request. An independent queued reply
  completed on the same open channels. Normal defaults exceed that test limit;
  this control does not establish the cause of a reported field stall.
  These are controlled local connections, not evidence of a regional NAT success rate.
- **Voice without another activity.** Two Windows Apps with independent Chrome
  pages exchanged Opus with increasing decoded samples and nonzero audio energy,
  while screen sharing, webpage watching and file activity remained absent.
  The current join, App association, subscription, Native preparation and
  playback functions retain that tested path: voice demand can prepare its
  route without a screen publication. The run predates the current package;
  it does not establish continuity through App restart or cross-network loss.
- **Live encoding changes.** Real Chrome room controls changed H264 and VP8
  while retaining the publication, external connection and media section. A
  VP8-only viewing connection continued using VP8 after an H264 preference.
  Two independent Chrome profiles also took a Browser share from H264 through
  an accepted AV1 candidate to actual decoding and presentation, with AV1
  output from the encoding pool. The old video retired only after that proof;
  the original audio continued across promotion and pause/resume. A real
  answer excluding AV1 retained the compatible picture and audio. These local
  controls do not establish upgrade cost on a constrained network. On a
  calibrated 1.2 Mbps UDP path, paired controls started from a decoded H264
  keyframe and exercised the measured target and injected missing and zero
  admission readings. All three trials presented AV1 while the original Opus
  stream continued without added concealment; selected-frame callback gaps
  across handoff ranged from 132 to 278 ms. The Browser redistributed the
  H264 sender's budget as the candidate started. The platform reported positive
  targets even in the injected cases; these do not establish recovery from
  actual starvation. Handoff retired the original track before either receiver
  element presented its frames sent during overlap. Those unpresented frames
  supply no quality comparison.
  A separate two-viewer control on the same shared uplink allowed the encoding
  pool to choose its own producers. Fresh sibling H264 frames were traced from
  encoder writes through primary RTP to selected presentation during a 133 ms
  AV1/H264 overlap and after promotion. The sibling's largest post-promotion
  presentation gap was 243 ms versus 91 ms in the H264-only control. Starting
  allocations and delivered dimensions differed, so this establishes compatible
  delivery through the change, not equal quality or a causal upgrade cost.
  The generated input, independent peers in one Chrome page and synthetic
  link do not establish physical display blackout or field-network behavior.
  A separate real Chrome pair sent and presented H265 Main through an
  ordinary sender, outside the encoding pool. The trial completed in 428 ms;
  a user quality edit reached 1.8 Mbps and 24 fps while retaining source audio.
  The browser did not expose encoder implementation or hardware efficiency.
  Integration checks retained the earlier pool path when an engine cannot
  read back its selected per-encoding codec; a known unsupported pool format
  still uses ordinary sending.
  Windows App controls changed the actual capture codec and selected software
  execution with generated window content and source sound. Decoded frames and
  audio continued on the same tracks and SSRC. Linux capture tests covered
  GStreamer encoding and negotiated-format admission; physical capture and the
  remaining platform controls stay in [TODO](./todo.md#now).
  At `440650483`, the Windows H264 low-latency configuration encoded generated
  1080p30 content on an RTX 4070 SUPER through the actual NVIDIA hardware MFT.
  Its first access unit decoded independently; all 140 emitted pictures decoded,
  with 30 fps steady output and no B pictures. This single-machine control does
  not measure an improvement against previous settings or gaming contention.
  Windows HEVC controls retained output through a live bitrate increase. Linux
  relay and Chrome checks covered changing SPS levels, a larger VPS envelope,
  receiver-level exclusion and resumption, and H264 fallback from invalid HEVC
  negotiation. [Codec evidence and device limits](./research/webrtc-encoder-pool.md#codec-interoperability-boundary)
  A production Windows worker requested AV1 Hardware on an AMD adapter with no
  AV1 hardware MFT, then produced a parseable independent AV1 frame through
  libaom Software with the original presentation timestamp. The supervisor and
  worker retired normally. This verifies missing-provider startup fallback;
  sustained load and other adapters remain outside that control.
  Focused Windows lifecycle checks distinguish actual software AV1 from a
  hardware or unknown implementation, cancel CPU return when that encoder
  changes, and preserve the requested execution mode. Their CPU-duration
  counters are supplied by the test. A separate loaded App control now joins
  real CPU limitation, the returning output's hardware H264 and fresh Chrome
  presentation on its existing track. A later return/stay comparison delivered
  larger frames after return but worse cadence and more freezes; differing
  output histories and allocations limit attribution. Net playback benefit
  remains unproven.
  At `c9920cf69`, rebuilt Windows Native regressions also covered overlapping
  processing and bandwidth limitation, withdrawal of the qualifying grant before
  the return keyframe, processing recovery, worker IPC and exported observations.
  Those decision checks use controlled readings; the matching Linux build
  exercised the real x264 admission and processing-timing producer.
  [Loaded receiver evidence](./research/webrtc-encoder-pool.md#rust-worker-cadence-control)
- **Microphone modes.** Real Chrome AudioWorklet/WebRTC loopback with synthetic
  PCM verified push-to-talk release, changed bindings, detached room-tool focus
  and voice-activation threshold/hold. Open mode loaded no gate worklet.
  Physical microphone sensitivity and background native talk-key capture remain
  outside these checks.
- **Synchronized viewing.** Independent local Browsers exercised direct playback,
  late join, autoplay refusal and trusted-click recovery. Windows App fixtures
  covered source selection, direct HLS, forwarded MP4, HLS VOD and clear static
  DASH, including independent viewers without source credentials. Controlled
  runs covered range reads, pause/seek, source refusal/retry, short signaling
  loss, expiry and release on shutdown. On self-signed HTTPS the MP4/HLS adapters
  were checked in Chrome. Other native-playable containers require an origin that
  permits Service Workers. A Linux VM exercised live HLS with program-date-time
  through direct and forwarded delivery using synthetic page discovery/control.
  The live controls used real Native approval, reading and peer delivery.
  No-PDT and opaque native-only live sources were rejected. Cross-network clock
  accuracy, first-picture latency and commercial live/DRM coverage remain open.
  [Playback and authority](./research/channel-network-design.md#synchronized-video-sources)

Website checks used the following samples. Catalogue coverage, Native webpage
windows for the embedded players and the reports from users' networks remain
open. [Website and field checks](./todo.md)

| Source | Observed scope |
| --- | --- |
| Bilibili ordinary video | A matched Windows App and unlinked Browser played 1080p AV1/AAC without login. Pause, unbuffered backward seek and forwarding off/on passed. The viewer could continue from cached bytes. |
| Bilibili original webpage | Two Windows Apps followed pause and seek on a public sample and retired playback when the source closed. The reported unexpected exit and member-only original-page case remain open. |
| Bilibili authorized member video | The sharer and an unlinked Browser without site login played past the preview limit, paused and sought forward. Protected tracks were excluded. Member-specific backward seeking remains open. |
| YouTube | Independent Browsers exercised ordinary-video playback, pause, seek and resume through room signaling in the official player, plus source transfer and retirement. A packaged Linux Server and Chromium took the player through private preview and room confirmation, and the same iframe continued in the room without a second Play action. Shorts coverage includes pause, resume and retirement. Ads, account/region restrictions, live and physical mobile use remain open. |
| PeerTube | Independent desktop Browsers followed play, pause, seek and resume through room signaling in the official player, with the same preview and confirmation check as YouTube. The public sample fetched media directly from its provider; private instances and physical mobile use remain open. |

## Device Evidence Boundary

An explicitly zero Browser and zero approved App at each end carried generated
screen video, duplex Opus, a hash-verified file and authenticated webpage video
in the same Windows run. A third viewer whose only route required the receiving
App to contribute was refused while those activities continued. Core controls
also cover a Native source carried outward by its own viewing Browser, removal
of the approved relation and non-author cached files. A subsequent matched run
bound two Browser pages to one App with a shared limit of one. Two rooms could
send to the same external receiver through one Browser while another receiver
waited. After both initial transfers completed with matching hashes, the waiting
receiver received its complete file through the other Browser. Admission updates
and the room writer's reassignment were observed on those actual paths.
Shared Auto was also exercised with matching Windows App and Browser artifacts.
Two Browser-only viewers played before a third viewer requested its only path
through the linked App. The App waited for its assigned input, supplied the
copy cost, obtained a reference decision from the Browser and delivered actual
RTP that the third viewer decoded. A four-viewer control started with one
output per runtime, observed a real capacity refusal, then admitted further
copies one at a time after the preceding receiver's proof. Existing viewers
continued playing in both controls. These were generated local streams, not
measurements of a physical network's capacity or end-to-end latency.

Combined Windows App reports were exercised with two rooms, duplex voice,
a cancelled file transfer and another continuing download. Both export modes
retained their activity relationships and outcomes; actual network addresses
appeared only when requested, and seeded credentials and content were excluded.
Process-restart controls retained recorded failure causes and the existing
WebView-exit fact in the previous-session export. A matching API 35 x86_64
Android App exported both report modes during actual MediaProjection capture.
Its model, OS and API matched the device; capture identity joined the MediaCodec
provider, actual format, first keyframe and local decoding. These emulator
results do not settle the [Xiaomi field report](./todo.md#now).

### Windows And Android

Local Windows package controls verified isolated synthetic-window capture and
decoding in an independent Chrome viewer. At `e82d56269`, the persistent shared
capture surface passed the real App parent/encoder-worker path with the unchanged
beta.146 Web. Independent Chrome presentation continued after a generated window
changed from landscape to portrait; stopping the share retired all its encoder
workers. This checks surface replacement and retirement, not sustained GPU-load
performance. A linked room's diagnostic export
opened a local WebView2 page and saved a combined ZIP with matching page and
Native room-writer records. Actual cancellation closed that page and reported
cancellation without downloading a fallback JSON. The remote room received
only the outcome, not the archive. A disconnected App retained page-only
export. Physical audio and independent-network checks remain open.
The Windows software AV1 worker encoded generated D3D11 content through the
existing NV12 converter, including a live bitrate change and a requested
keyframe. An independent decoder read every emitted frame and confirmed the
limited-range colour samples and their positions. The worker also checked
that libaom borrowed the mapped input rather than allocating another image.
These short controls do not establish sustained real-time throughput.

A software-worker control bound to one logical CPU found VP8 slower than AV1.
Stack samples located the VP8 delay in row synchronization among four encoder
threads sharing that CPU. This artificial affinity condition does not establish
normal multi-core behavior. The receiving Browser did not accept AV1, so it also
does not establish a presentation comparison or an automatic fallback policy.
The control exposed a sampling reset that treated long synchronous
encoding as idle. The shared software observer now retains that work while
still resetting after actual idle; its inherited sample warm-up remains.

On an API 35 x86_64 emulator, Android App checks covered system-browser
startup, local chat, image preview, system Back, notification Stop and saved
room/history restoration. A linked room opened the local launcher in system
Chrome and downloaded a combined diagnostic ZIP with matching App and page
identities. Canceling collection closed that tab without a second ZIP or
page-only download. These download controls use the shared Web bundle with
the Windows App; they do not establish the cause of the reporting phone's Open wait.
The same platform encoded generated MediaProjection content with the declared
software provider `c2.android.avc.encoder`, and Chrome decoded the local preview.
A debugger using the freshly built library's symbols observed an exact PTS-matched
submission/completion pair at the shared usage estimator. This confirms the
Android processing-observation path, not sustained throughput or CPU return;
the emulator supplied no hardware encoder for a corresponding execution check.

On that software-only emulator, a synthetic distinct-provider configuration
failure exercised Auto's software retry with unchanged H264 settings. The real
software MediaCodec produced a valid first SPS and a decoded, visible WebView
picture. This verifies fallback orchestration and software startup, not a
hardware vendor's failure path or sustained throughput.

The system-WebView shell on the same API level passed local room creation,
entry to a separate Windows App's private room, App linkage, popup return and
page retention through Home and rotation. System file dialogs saved a combined
diagnostic ZIP and chat text with matching bytes, and selected multiple files.
Web microphone capture required `MODIFY_AUDIO_SETTINGS` in addition to runtime
and page permission; adding it restored an active audio track on the same
WebView 124 control. Delayed incoming-stream playback also required disabling
the shell's extra gesture gate, consistent with the
[WebView calling setup](https://learn.microsoft.com/en-us/azure/communication-services/quickstarts/voice-video-calling/get-started-webview).
The same delayed stream then played after its initiating gesture expired.
Selecting a screen source opened system projection consent
without another confirmation click, and cancellation returned to the same room
document. These checks used the updated shell and Web with beta.130 Native.
Public HTTPS entry, physical devices and the reported phone timeout remain open.
The matched package check also reopened the same Native-owned room and saved
message after an App restart. Its exported diagnostic ZIP included the active
software H264 encoder's implementation and numeric CPU, bandwidth and unrestricted
durations. This confirms export coverage; it does not measure a CPU-return decision.
With beta.123 on that emulator, changing the guest default interface from Wi-Fi
to Ethernet retained the same service process, Native session and local room
writer. Normal room reentry completed before and after the change. The room
sockets used loopback and survived; this does not establish recovery after a
transport interruption or resolve the reported phone timeout.

A Windows App control interrupted only the Native writer's signaling connection.
The same writer rejoined while both Browser documents and their sockets stayed
open. An ordinary guest reentered through the room button, read the retained
history and sent a confirmed message without media or a page refresh. This
exercises writer readmission, separately from the Android interface control;
the reporting phone's timeout remains unclassified.

A later API 35 run queried software encoder capabilities before projection,
then explicitly selected the named software H264 provider for real projection.
An independent Browser guest decoded that output and a subsequent Auto share.
After the standard AV1 negotiation repair, continuous generated motion on the
same platform reached an independent Chrome 124 guest as software AV1. The
guest accepted the standard Main-profile format, decoded it and produced a
visible frame callback on the same track. Auto format, Auto execution and the
2 Mbps ceiling were unchanged; admission used real SDK feedback. The source
and guest remained visible in split screen, and the captured output was
320×314. This establishes the software presentation path on that emulator.

With matched App and Server builds at `56180680b`, manual H.264 failed to
start with 2160p and 240 fps limits on an isolated API 35 x86_64 emulator.
Changing only the preset to Light restored sharing without clearing data.
An independent Chrome 124 guest on that emulator displayed changing frames
over UDP. A separate 51-second Light run yielded 908 distinct source frame
numbers at the viewer. HD with Auto also delivered H.264 followed by AV1.
One HD start briefly showed a waiting message over a retained frame. Two
instrumented retries kept the foreground picture through trial withdrawal
or promotion. The cause of the earlier wait, physical-device VP8 failure,
audio and performance across networks remain unverified.

The delivered beta.144 control kept the selected software encoder's logical
lifetime and cumulative limitation readings through a MediaCodec resize from
720×634 to 556×490. The same Browser track continued decoding and presenting.
This establishes observed resize continuity, not the CPU-return condition or
frame timing during resize.

With the matched beta.148 APK, the API 35 x86_64 App selected AV1 and Software
through the normal share controls. Its generated single-app projection first
reached independent Chrome 124 as H264, then as AV1 from
`c2.android.av1.encoder`, with decoded and presented frames advancing. Changing
the active share to Auto retained Software and returned the same Native output
and Browser track to H264 through `c2.android.avc.encoder`; the AV1 demand
retired. Decoded frames advanced from 2,140 to 3,041 after the change, and normal
Stop released projection. This verifies manual selection and live return on
the emulator. The App briefly took foreground during the interaction, so this
run does not measure frame-by-frame handoff interruption. The receiver did not
negotiate HEVC; physical providers and HEVC remain outside this control.

The separate `c9920cf69` test APK included the processing-observation correction;
it did not replace delivered beta.144. On API 35 x86_64 with Chrome/WebView 124,
after the App's own Watch was withdrawn, the sole visible Chrome receiver
presented H264, promoted to software AV1, and returned to H264 on the same output
and video track. Decoding and presentation continued for the 15-second post-return
window. Opus retained its track and advanced decoded samples, but zero energy
does not verify audible sound. The last AV1 sample showed 13.8 seconds of
continuous processing restriction at a below-ceiling allocation; a gap before
retirement prevents attributing the switch to the 40-second CPU rule.
No external load was applied, and normal Stop released MediaProjection.
Sustained-load attribution and physical-device behavior remain unverified.

An unloaded beta.141 control stopped at 67 AV1 access units on both the Native
output and Chrome decoder while capture continued. A reader-instrumented
follow-up recovered on the same AV1 track after a queued-RTP wait and a codec
resize, with a longest visible gap of 2.215 seconds. Source review found an
[Android 15 software encoder initialization interaction](https://android.googlesource.com/platform/frameworks/av/+/android-15.0.0_r1/media/codec2/components/aom/C2SoftAomEnc.cpp#623):
an initial pending sync request can suppress later requests. The Android adapter
now waits for its first complete picture before sending an explicit sync request.
An API 35 x86_64 control then produced a mid-stream AV1 independent frame after
a Browser PLI within the same MediaCodec lifetime, without a restart or resize.
The exact Native access unit was visibly presented by Chrome. H264 startup and
automatic AV1 presentation also progressed. The two viewers did not converge on
one AV1 encoder in that control.

After the pending-proof and in-flight acknowledgment corrections, the matched
beta.144 control retained one selected guest AV1 track while its output joined
the encoder already used by the App's own page. Both outputs remained on that
encoder; over a ten-second window, Native admitted 221 to 236 access units,
Chrome decoded 221 to 235 frames with no new keyframe or PLI, and visible frame
callbacks advanced from 200 to 214. The source and Browser were visible in
split screen. The preceding fullscreen interval had paused the source and
produced only keyframes; it does not measure moving-source performance.
These controls do not establish physical-provider behavior, independent
two-viewer continuity, or sustained CPU-overload return.

The revised trial allocator preserves the compatible picture's current
allocation and restores it on withdrawal, independently of Opus and unrelated
outputs. Native Driver checks cover those decisions. A matching Android build
on the API 35 emulator also withdrew an accepted AV1 candidate whose presentation
receipt was withheld: real SDK feedback fell under a 509 kbit/s path limit, and
the candidate disappeared 2.79 seconds after acceptance, before its deadline.
During the next 30 seconds under that limit, independent Chrome 124 presented
79 newly decoded H264 frames and received 1,500 new Opus packets with positive
sample energy, retaining both streams and the video element. This establishes
continued live picture and audio beyond buffered data. The H264 allocation
briefly reached zero and the longest presentation gap was 2.001 seconds; later
trials remained possible. This revision is included in delivered beta.135. An
earlier post-promotion control stalled AV1 under 240 kbit/s after H264 retired;
that recovery and physical-device performance remain unverified.

With matched beta.94 packages, Android Browser chat reached the Windows room,
and the Android Browser displayed an image sent from Windows. It decoded
video and the generated source tone from Windows Native capture.

Matched Windows WebView2 and Android Chrome endpoints exchanged chat, video
and synthetic audio on local P2P UDP, with the Android endpoint on the same
kind of emulator. Its real MediaProjection picker and Native MediaCodec
sent synthetic app content to Windows Chrome and resumed the same grant after
Home. Stop released projection and encoders. Two Windows Apps also
decoded a Native-to-Native relay on one machine. Physical handset capture,
rotation, sound, suspension, media-path loss and ARM64 runtime acceptance remain
open. ARM64 package inspection was static. Candidates with a different private
protocol require matching-package acceptance. MuMu's legacy OMX service can abort
during encoder creation. Firefox on the tested emulator decoded incoming H264
but could fail to produce a relayed picture. [Android capture](./research/cross-platform-client-runtime.md#android-capture-bridge-assessment)

Windows package checks covered native window capture, attended pointer/keyboard
input to an owned window, WebView fallback, saved-site navigation, local HTTPS
entry and orderly shutdown. WebView permission and speaking-indicator controls used fake
devices. Closing a detached room panel preserved an actual attachment save and
its room-owned progress and receipt. Saved bytes matched the source and
cancellation left no saved file. Simulated microphone voice continued between
the panel and pinned overlay. Settings accepted pointer input and Escape
dismissed them before pinning. The underlying window received clicks and
scrolling through the pinned overlay. Focus return, title-bar dragging and
dismissal also passed. Native checks with synthetic speaking states confirmed
80% opacity and restoration of the same window to an opaque, interactive panel.
Background opening preserved another owned window's foreground state.
Physical microphone/camera behavior, permission reset across process
restart or active capture, protected/admin windows, manual source selection on
the reporter's setup and physical window audio remain
outside those checks. An isolated shutdown stall remains unexplained.
[Desktop runtime](./research/cross-platform-client-runtime.md#30-system-webview-client-evaluation) ·
[Attended input](./research/room-interactions.md#attended-remote-control-prototype)

### macOS And Linux

macOS 15 ARM64 CI at `fbd227a5d` built Server/App and compiled Native capture tests.
Synthetic VideoToolbox H264 round-trip controls covered quality feedback,
source timestamps, static refresh, forced keyframes, resizing and an independent
subscriber. The HEVC control produced an independent Main picture accepted by
the production parameter-set and negotiated-level check; it did not decode HEVC.
VideoToolbox reported paravirtualized hardware execution for both codecs.
The implementation observation appeared after the first valid picture, including
after the H264 session was replaced on resize.

Software AV1 controls independently decoded separate NV12 plane strides and
generated BGRA conversion. The libaom worker retained implementation identity
through bitrate changes, forced refresh and resizing, and retired normally.
The separate output-policy test returned to an independent H264 frame under
injected CPU limitation while another reader retained AV1. These checks cover
the platform worker and return decision separately; a loaded macOS share
through a real Browser, physical capture and Intel Mac execution remain open.
[Native platform and codec run](https://github.com/TNTcraftHIM/Piik/actions/runs/48659868989)
Earlier checks exercised LaunchServices
startup and startup-error cleanup. System Quit, Dock/Finder return,
permissions, physical capture, sound and input require device acceptance.

Linux VM evidence covers software encoding, decoded picture and Opus, picker
cancellation/retry, and sound-service loss with chat and picture continuing.
GNOME Portal/PipeWire checks exercised real consent, input and global stop.
Firefox 151 exposed a picture-proof defect: its valid inbound codecId reference
was rejected because no transport statistics object was supplied. Web revision
`574209921` resolves that codec reference directly. With the existing beta.149
Linux App, manual software AV1 then became the selected picture: decoded frames
advanced from 499 to 950 and presented frames from 500 to 955. Returning the
active share to Auto switched the same selected stream and SSRC to H264, with
decoded frames advancing from 1,045 to 1,462 and presented frames from 1,046 to
1,466. Unobscured screenshots showed the generated source counter progressing.
This local mixed-revision acceptance does not change the delivered beta.149
packages or establish hardware-provider, handoff-gap or WAN performance.
A separate Linux control used the same App/Web revisions and generated Portal
capture to present software HEVC through `x265enc` in Windows Chrome 160.
The current displayed track matched the HEVC Main RTP stream and advanced its
playback frames from 497 to 500. Changing the active share to Auto switched
that same displayed track and SSRC to H264, with playback frames advancing
from 1,068 to 1,071. Independent screenshots showed the source counter progressing.
The local QEMU network needed a dedicated TURN fixture after direct ICE failed;
this verifies codec selection and actual display, not direct traversal or WAN.
The observation did not measure frame-level continuity at the switch. The
test Browser, App, TURN service and VM exited, and GDM configuration was restored.
GNOME can retain cancelled shortcut prompts and Mutter can leak an unstarted
session after Piik releases its resources. Stock Alpine OBS Studio 32.1.2 and
Flathub OBS Studio 33.0.1 with libnice passed picture, sound and stop/restart
checks on repeated local WHIP input, with synthetic sources and Firefox in a
separate network namespace. Hardware encoding, physical sound, other desktop
configurations and cross-NAT OBS delivery remain open.
Generated Linux frames also passed the actual x264/x265 encoding owners,
independent-first-frame checks, live bitrate writes and forced keyframes;
an independent decoder read both outputs. The short control does not measure
bitrate convergence. An injected post-Playing input failure retired that pipeline
before another provider produced an independent H264 picture from the same
capture frame. Failure after usable output terminated the worker without trying
a third provider. This exercised software GStreamer pipelines, not a physical
hardware-provider failure. The Linux software AV1 worker also produced initial and
requested independent Main pictures through the system AOM plugin. A separate
equal-content control confirmed smaller output after a live bitrate reduction;
it did not establish convergence to the requested rate. Explicit I420 input
prevented an unintended High-profile output, and allowing the quantizer to vary
was necessary for rate control. The AOM worker's implementation reader now has
actual-output, resize and retirement checks. A delayed-reader control separated
encoder service from the ensuing downstream wait. In a direct Browser control,
CPU contention increased actual AOM service time without output-queue waiting;
the preview decoded AV1 and an independent receiver decoded H264 and generated Opus.
Repeated resizing reset the processing history before its 120-sample warm-up
completed, so no CPU restriction or return occurred in that control. An
output-correlated 720p30 control subsequently exercised actual AOM overuse and
AV1-to-H264 return on the same direct Chrome stream, with a separate H264/Opus
reader continuing. A subsequent sustained control retained the same five CPU
pressure processes after return. Both direct Chrome viewers presented 720p at
about 30 fps for 20 seconds without a new freeze, and the independent Opus
stream continued without additional loss or concealment. The returning x264
worker's matched processing samples had a 3.62 ms P95 and no output-queue wait.
These generated Linux VM controls establish a sustained return under that
workload; physical capture, other workloads and network paths remain open.
[Processing observation](./research/webrtc-encoder-pool.md#rust-worker-cadence-control)
Headless Native AV1
controls additionally forwarded Main8 and Main10, restored a late reader's
sequence header and retained the negotiated tier restriction.
[Platform findings](./research/channel-network-design.md#implementation-boundary) ·
[Local OBS input](../crates/server/README.md#local-obs-input)

## Adaptation Boundaries

An owned-kernel comparison established a playing S→A→B→V path and a separate
real file connection between A and V. The corrected nearer-parent candidate
automatically moved the picture to S→A→V after the Browser's ordinary proof;
the baseline stayed with B. In a subsequent candidate observation at about
10 fps, same-page frame callbacks measured 116.7 ms across the handoff and
202.7 ms as the largest selected-frame interval over 38.38 seconds. Reported
freeze/pause counters did not increase. The independent 16 KiB file completed
with the expected hash. These are generated Chromium presentations on that
topology, not a physical-display or general network-latency guarantee.

An ordinary App relay pair also exercised sustained limitation of two external
outputs. Automatic movement to an independently supplied relay restored larger
pictures for the moved viewer and its sibling, then retired the old copy.
The comparison recorded a freeze during overlap and differences before the
trial; it establishes a beneficial case, not harmlessness across conditions.
When that bottleneck was removed at the real limitation trigger or after the
candidate's first presentation, the original picture recovered and the
candidate withdrew before selection. The latter control matched the
restriction duration but not the shaped queue history; its recovery differences
do not establish a causal trial benefit.
The Native endpoints forwarded existing encoded pictures, so worker-owned CPU
attribution remains separate. [Paired relay evidence](./research/network-lab.md#playable-route-improvement)

Loopback and conditioned networks exercised UDP recovery, relay departure,
cold file/voice relay through an idle room peer and optional packaged Linux
Server forwarding with room-scoped leases. An Android App delivered signed
history, chat and decoded H264 across two independent public UDP egresses.
A same-egress run received STUN replies without peer datagrams. Its cause,
population NAT success rates, sustained load and typical recovery times remain
open. Random-port preparation was measured with two capable Native endpoints.
Single-App linear mapping, changing IPv6 during ICE setup and PCP-to-NAT-PMP
fallback have separate controlled workloads. At `440650483`, the rebuilt Native
survey fixture also covered ascending and descending port wrap, preserving both
linear segments through the existing wire-window limit. This is a local UDP
control, not an independent-network connection result.
[Network laboratory](./research/network-lab.md#rust-process-controls) ·
[NAT controls](./research/nat-traversal.md#random-mapping-collision-control)

Constrained encoder controls covered independent outputs, recovery and source
clocks. Injected Windows software encode delay triggered a resolution reduction.
Physical GPU contention and game performance remain unverified.
Synthetic tests cover stereo, SDR conversion and
GPU tone mapping. Physical acoustics, HDR appearance and mixed-display changes
under load remain open. Full HDR and surround sound are outside this phase.
Native system-output capture can include Browser room voice, and its automatic
exclusion is [held](./todo.md#held-by-owner). [Encoder measurements](./research/webrtc-encoder-pool.md) ·
[Fidelity](./research/media-fidelity.md) · [Audio boundaries](./research/channel-network-design.md#input-and-sound-boundaries)

## Interpretation

Acceptance applies to the identified artifact, platform, source and network.
Field reports and physical-device checks are tracked in TODO.
[Build identity](./standards/versioning.md) ·
[Earlier verification record](https://github.com/TNTcraftHIM/Piik/blob/f634a7e252f8344419c2ff6825272703252498e4/docs/verification-status.md) ·
[Open work](./todo.md)
