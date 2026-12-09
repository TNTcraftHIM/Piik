# Current TODO Ledger

This ledger holds unfinished work and the owner's holds.

The 3.0 internal candidate packages the Windows App, the Linux Server and the
Android APK. macOS packaging is outside this candidate. During the feedback period, confirmed
blocking defects in startup, room access, conversation, media, recovery and
shutdown come first; UI polish, terminal presentation and alternative views do
not delay that delivery. Defects that also apply to published 2.x go to its
maintenance line.

## First public 3.0 release

The release waits for the public contract, the major-version cutover, the
accepted first-release work in [ADR-0018](./adr/0018-quiet-topology-improvement.md)
and the [codec and adaptation contract](./standards/media-quality.md),
plus any confirmed blocking defect a maintainer can reproduce. Other planned
features and reports awaiting field reproduction remain in Now or Next.

- [ ] **Cut over to 3.0.** Maintainers prepare a separate 3.0 deployment,
  refuse recognized incompatible configuration at startup and keep historical
  2.x references attached to a published 2.x revision.
  Exercise the Rust release jobs and align the homepage, help, downloads and
  Demo with the published packages. Build a matching App/Server/Web candidate
  for the owner's review of the first share. Ending 2.x maintenance or adding
  upgrade guidance is not decided.

## Now

### Engineering and delivery

- [ ] **Expanded 3.0 beta feedback.** Collect reports against the matched Windows
  x64 App, Linux x64 Server and universal Android candidate, targeting expanded
  feedback during the week of 7–13 December. Prioritize first
  invitation, actual picture and voice, continued use and attachment access.
  Reproduce reported failures at their owner; the [existing checks](./verification-status.md)
  do not need repeating unless affected code or conditions change.
- [ ] **3.0 playable-route improvement acceptance.** Complete the first-release
  proof of benefit for quality-driven moves. In the existing matched two-viewer
  comparison, release the incumbent's restriction after the candidate starts
  presenting but before its comparison completes. Correlate both viewers'
  picture, freezes and recovery with sender clearance and route selection or
  withdrawal. Establish whether delayed natural recovery can cause an equal-only
  or harmful move before changing the policy. Nearer-parent comparison has its
  own structural reason; platform encoder acceptance stays with the task below.
  [Controlled switch evidence](./research/network-lab.md#playable-route-improvement)
- [ ] **Automatic encoding under load.** Complete Native automatic codec and
  execution changes for the first public release. Evaluate output-specific CPU return
  against additional workloads and receiver conditions, measuring service,
  waiting and delivery rather than inferring CPU pressure from low frame rate.
  Field-test Windows, Android and Linux hardware processing feedback under
  sustained load; complete the VideoToolbox adapter.
  Account for estimator warm-up and worker replacement, and separate return
  benefit from the cold-start cost of a required H264 handoff.
  Verify macOS and Linux libaom return through the actual worker and a directly
  connected Browser, including the compatible output and independent subscriber.
  Verify sustained Android software overload and visible return, including
  receiver presentation after return.
  Extend Browser CPU-return acceptance to real workloads and constrained links.
  [Existing load controls](./research/webrtc-encoder-pool.md#rust-worker-cadence-control)
  Field-test the corrected encoded-frame queue under sender backpressure.
  Correlate Browser RTP headers with its buffer-clear event before changing
  large-H264 admission. The pinned Native payloader's measured frame spans
  exceed Chrome's default generic buffer; the [existing controls](./research/webrtc-encoder-pool.md#large-h264-reassembly)
  do not identify the first wire loss or show that removing Piik's byte limit
  repairs delivery.
- [ ] **Additional codecs from actual demand.** Complete the remaining
  first-release AV1/HEVC acceptance in Android, macOS and Linux,
  using mature encoders and actual platform capabilities, with a compatible
  software path where hardware is unavailable. Field-test Windows Auto on additional capture
  adapters and receiving browsers. Extend the
  real-feedback trial observations to difficult networks, preserving the
  compatible picture and independent audio when a candidate loses its allocation.
  Complete Android trial withdrawal under falling feedback, measuring the
  sender's grant at promotion and its effect on the compatible picture before
  accepting the isolated experiment. [Android evidence](./verification-status.md#windows-and-android)
  Measure the compatible picture's quality during Browser codec changes on
  constrained uplinks, separating concurrent transmission from the player's
  handoff. Presentation of previously buffered frames does not establish the
  cost of the concurrently transmitted frames.
  Browser H265 and AV1 trials have real local codec and
  presentation evidence. Their trial ceiling is not proof of spare capacity;
  measure its effect on the compatible picture, including unknown and low
  grants, before accepting it under contention.
  Prove decoder failure separately from queued or priming
  frames before choosing a fallback; keep experiments outside the candidate.
  Compare hardware and software under matched contention before choosing an
  automatic execution policy. Settle H264 receive-level admission against the
  actual negotiated format and decoder evidence before changing the existing
  profile-only compatibility rule.
  Complete end-to-end acceptance of
  advanced-codec delivery from Browser and App publishers through a
  participant's App to their own page on the remaining platforms and independent
  networks. Verify suspension of redundant compatible upstream video after
  own-page promotion and its recovery on constrained uplinks and the remaining
  platforms. Advanced pictures
  through an App forwarding to other readers remain after-release work.
  With that path, accept an external AV1 sequence's expansion within negotiation
  by replacing the feed on an independent frame, retaining the old feed's
  declaration and the negotiated receive limit.
  [Codec design](./research/webrtc-encoder-pool.md#codec-interoperability-boundary)
- [ ] **Transparent encoding choices.** Complete the remaining platform paths
  for the shared format and execution controls;
  Windows checks cover manual advanced-format trials, compatible siblings and
  actual CPU output. Keep the labels short and actual results separate from
  preference. Automatic selection must account for receiver decoding cost as
  well as successful presentation.
- [ ] **Native preparation resource policy.** Establish the Pool socket allowance
  from measured process resources and validate the five-second active deadlines.
  Extend the Linux resource controls to other supported runtimes and independent
  networks. Keep new mappings, traffic on existing mappings, authenticated
  completion and delivered media separate.
  [Preparation controls](./research/nat-traversal.md#random-mapping-collision-control)
- [ ] **Current candidate priority: NAT connectivity.** Verify relay discovery
  and early relay preparation on independent networks and during concurrent
  activity demand. Field-test initial ICE retirement with finite candidate work,
  including results queued for the original RTC. Identify proxies and
  tunnels in regional reachability measurements. Trace the reported sequential streamless Browser attempts
  against standby admission, activity demand and the App's own preparation.
  Complete review and actual-pair acceptance of the
  [multi-address Pool/Search candidate](https://github.com/TNTcraftHIM/Piik/tree/codex/nat-retained-path), preserving early known
  endpoint checks when the additional pool is still preparing or cannot be
  allocated. Keep the accepted real-pair and selected-media evidence gate.
  Find why a same-egress Android run received STUN replies and no peer
  datagrams.
  For the reported Linux Browser ICE failures beside working IPv6 viewers,
  compare both endpoints within the failed attempt's collection window before
  attributing the failure to a NAT mapping class or changing the probe budget.
### Field reports and platform acceptance

- [ ] **Android local room commands time out.** In the beta.120 report,
  the export lists a connected channel and Native room writer, but does not
  establish their recent progress; browsing and voice commands time out. The same-device RTC pair
  also fails; those room commands use the channel WebSocket, not RTC.
  Trace Native request handling and replies on fresh launch and network change
  on the reporting handset.
  The reporter tried Edge and the device browser. The web-only export omits
  native tunnel stages, so the separately reported public-address wait remains
  unclassified until App evidence is available.
- [ ] **App approval and report delivery.** Retest the beta.120 Android case
  where approval waits and App report export fails despite an authenticated
  control socket. Cancellation now reloads saved approval state, and a fallback
  report includes the export failure's stage and exception. The Native recorder
  retains save-task failures and platform cause chains. Locate the original
  HTTP failure on the reporting device. Keep the separate Windows report's
  public-name resolution failures and Browser STUN lookup errors separate from
  this phone case; its Native capture did produce a local picture.
- [ ] **Native remote control interruption.** Retest the abrupt beta.120 control
  endings with the corrected transport. The source export records input-binding
  loss before consent ends, but does not identify the initiating endpoint.
  Correlate the release reason and controller transport when reproducing;
  transient send-buffer growth alone must not close a usable input channel.
- [ ] **2.x invitation and viewing failure (#583).** The public-address
  allocator returned HTTP 429. A later viewing retry entered the room and was
  still checking its P2P path when exported; the original disconnection is not
  recorded. Direct further NAT testing to the 3.0 beta or suggest a virtual LAN.
  Further 2.x network investigation is deferred while the 3.0 mainline converges.
- [ ] **Android 2.x screen picker waits (#582).** Trace one failed ColorOS /
  Edge attempt across browser handoff, App request admission, system consent
  and capture-service startup using the correlated permission stages in the
  browser diagnostic report. The reported spinner alone does not identify
  which owner is waiting; the reporting device has not been retested.
- [ ] **Android self-preview loses its video track.** A beta.108 report on a
  Xiaomi 17 Ultra running Android 17 reproduces across browsers on the sharing
  phone. Its local ICE/DTLS connection succeeds,
  but two assigned flows fail immediately after a second remote offer and lose
  one of their two tracks. Neither output admits a video access unit. Identify
  the Native output-retirement reason and negotiated video format with the
  completed capture diagnostics before changing capture or network policy;
  zero sent frames does not establish no encoder output.
- [ ] **2.x SFU remote control recovery.** Field-test the maintenance candidate
  for [#578](https://github.com/TNTcraftHIM/Piik/issues/578), where input becomes
  unavailable while media continues. Identify the original close trigger and
  verify that a fresh control request remains available on the reporting setup.
- [ ] **Linux VA encoding colour corruption (#580).** Compare the reported
  Intel Arc low-resolution system-memory NV12 upload with packed-RGB input
  converted to VA memory on the same device. Verify image geometry and format
  negotiation before changing the maintenance pipeline or its 3.0 counterpart;
  inserting a converter after the affected NV12 upload may preserve the fault.
- [ ] **Desktop sharing recaptures room voice.** Retest the 3.0 explicit Piik
  exclusion report after the WebView audio-process correction. The generated
  App capture control verifies the selected audio root; full-desktop exclusion
  on the reporting setup remains unverified. Keep the earlier version-unknown
  desktop-share report separate.
- [ ] **OBS WHIP frame-stall field acceptance.** Retest the corrected reader
  queue on the reporting setup in a matched package. The high-detail OBS
  control now forwards and decodes at 60 fps without the reproduced freezes;
  brief keyframe presentation gaps remain. Keep these separate from built-in
  capture under CPU load. [Queue policy and control](./research/webrtc-encoder-pool.md)
- [ ] **Proxy-dependent connections drop.** Correlate the reported 3.0 room
  activity with proxy process state, TCP failures and host/network resources.
  The reporter uses system proxy without TUN, and the trigger is not yet
  confirmed. Native UDP preparation uses direct sockets and UDP observations;
  neither a Clash UDP-association failure nor a product proxy-setting change
  has been established. Collect a timestamped failure before choosing a remedy.
- [ ] **Green edge in local preview.** The beta.120 windowed-game screenshot
  still shows the edge. The earlier beta.108 report used 1920×1082 AV1 and
  WebView2 158.0.4370.45 D3D11 playback; the active adapter is unknown.
  Chromium documented an AMD shared-texture defect with matching top-row
  corruption, and the reported Chromium tag still enables that feature.
  Compare the same frame's intrinsic rows and composed preview, then isolate
  `D3D11VideoDecoderUseSharedHandle` on the affected hardware while retaining
  the same decoder and sample. Generated NVIDIA and AMD controls have not
  reproduced the field fault. [Upstream defect](https://chromium.googlesource.com/chromium/src/media/+/8562ac87ae870337c5abf45d85d3383ccd9cd5a7)
- [ ] **Windows process exit.** Retest the corrected child-output reads with
  physical capture on the reporting setup. Verify the interrupted-session
  record and manual export. The overnight sharing failure is a separate
  report: identify which live resource stopped.
- [ ] **iOS synchronized playback.** Verify ManagedMediaSource admission on the
  reported iPhone 11 and periodic stalls on iPhone 17 Pro Max. Record actual
  format, playback mode, reads and seek events. Check element-volume
  restrictions against audible output.
- [ ] **App path-preparation field acceptance.** On independent networks, verify
  preparation feedback through App-assisted viewing, Native voice relays and
  file-only App pairs.
  Correlate the displayed result with the selected path and actual playback.
- [ ] **App entry and invitation feedback.** Verify first approval without a
  page reload and stable App feedback on the reporting public site.
  Prioritize beta.125's phone Open wait: the same invitation opens in a laptop
  App on the same Wi-Fi, while the phone's launcher keeps waiting for Open
  and bookmarks. Its page-only report records no Open completion after
  29 seconds; determine whether the request reaches the App and the remote probe.
  The report omits App data after full collection did not finish promptly;
  diagnostic download failure was not confirmed.
  Returning Piik to the foreground did not restore it. Investigate the matching
  [Android certificate-library issue](https://github.com/rustls/rustls-platform-verifier/issues/264):
  synchronous public-CA revocation requests can block runtime workers and their
  timers. Local HTTP, self-signed HTTPS and one ordinary public-CA HTTPS
  control did not reproduce this; the affected phone's blocked operation
  remains unlocated.
  Field-test the shared Android verification handoff on the affected phone,
  including local command progress and full App export while Open waits.
  The trust policy is unchanged; cancellation of the synchronous verification
  itself remains an upstream limit.
  Locate beta.120's reported minutes-long Open request before the temporary-address
  error. The source probe's five-second timeout does not cover the whole launcher
  operation; correlate the saved Open timing, Browser timing and the same
  device's ordinary-browser result. The error alone does not establish expiry.
  Field-test self-signed HTTPS invitation entry on the reporting virtual LAN
  after explicit certificate confirmation, including the Native connection.
  Retest the reported Cloudflare startup exit using the new diagnostic stage
  on the affected network.
- [ ] **Quick Tunnel address throttling.** Review automatic retry after an
  address-allocation HTTP 429. The helper reports the status without response
  headers, and the App uses the edge-reconnect schedule for new allocations.
  Establish an allocation-specific retry signal or policy; no duplicate
  allocation was found in startup, page remount or replacement while acquiring.
- [ ] **Windows interaction stalls.** On the reporting setup, compare host
  queue delay and renderer frames during More options, playback-popover closure
  and maximize/restore. Keep Native queue summaries separate from renderer
  timing and physical frame presentation.
- [ ] **Missing chat thumbnails.** On the reporting setup, trace the message
  through stored history, media clearing and rendering. Check whether the
  failure affects older history, new messages or both.
- [ ] **Webpage startup and seek delays.** On the reporting source, identify the
  delivery path and measure time to the first read, connection and picture.
  Trace stalls and position realignment after seeking through Sync watching.
  Define the delivery owner's outcome for a completed route search before adding
  a terminal Watch state; a missing upstream alone also covers pending attempts
  and capacity that can become available.
- [ ] **Webpage source selection on the reporting setup.** Verify that choosing
  another video, changing its media source, and confirming or cancelling private
  preview preserve the expected viewing state on the reporting website.
  If the original webpage closes when a viewer joins, correlate its stop reason
  with the activity, selected page and first App control close on the reporting
  Windows setup. Reuse the completed local popup, consecutive-replacement and
  same-page player-selection [controls](./verification-status.md#current-evidence).
- [ ] **macOS quit confirmation.** Verify the AppKit confirmation, reachable
  Dock entry and continued operation in the background, remembered Background/
  Quit and restoring Ask, explicit exit and system termination in the packaged App.
- [ ] **Native optional-flow acceptance.** Record whether the receiver presents
  playback and produces audible sound on physical hardware. Reuse the
  [Driver and SDK controls](./research/network-lab.md#native-desired-capacity).
- [ ] **Apple UDP source selection.** Include the merged
  [Apple IPv4 source-selection fix](https://github.com/n0-computer/noq/pull/912)
  in macOS acceptance before changing the UDP dependency. Keep patch ownership
  in the [Native provenance](../crates/native/README.md#rtc-dependency).
- [ ] **Audio device acceptance.** Verify physical output selection across shared
  players. Retest beta.120's first-use device refresh on the reporting PC:
  opening settings should not capture, while an explicit refresh can request
  the missing permission and retire its temporary microphone immediately.
  On unplug, check that the waiting player offers a device choice,
  retains the selection and recovers on replug. Check audible message alerts with the Windows
  App focused and in the background, including when it is visible but unfocused
  or behind another fullscreen window. Check alert suppression while its room's
  conversation popout is focused. Compare throw sounds in their intended window
  states.
- [ ] **Capture device loss.** On real hardware, validate what a Windows share
  does when its graphics device is lost (`capture/gpu.rs`, `capture/frames.rs`),
  then state the accepted behaviour in the
  [media standard](./standards/media-quality.md).
- [ ] **Webpage viewer readiness.** Reproduce reports of a loading viewer shown
  as already watching, including Native original-page playback, in the viewer
  surface and the participant list.
- [ ] **Virtual LAN invitation and page access.** For intermittent Android 2.x
  failures across browsers, correlate the selected virtual address, effective
  firewall rules and incoming requests. Establish whether page access or media
  delivery failed. Where only the tab title appears, capture the stalled
  document or script response.
- [ ] **Intermittent App-to-Browser virtual LAN video.** After initial playback
  is reachable, correlate the reported connection replacement, about every 22
  seconds, with receiver frame counters and the first flow-retirement event.
  Host capture and encoding continue during the cycle.
  Separately, a beta.110 shared-screen report has repeated picture recovery and about one
  second of voice delay; identify its actual endpoints and first retirement
  event. The frozen package predates the new Auto admission and idle-pool growth.
- [ ] **Calibrate 3.0 forwarding on independent networks.** Compare the
  [bounded probe and standby policy](./research/channel-forwarding-plan.md#route-planning-procedure)
  with on-demand routing on Browser/App combinations under matched workloads. Measure time to usable media,
  coverage, connection attempts, idle cost and disruption. Repeat the
  [file and voice recovery control](./research/network-lab.md#file-forwarding-during-a-room-call)
  on a shared physical uplink.
  Reuse local diagnostics for aggregate candidate outcomes, first frame and hops.
  Compare capability-based relay ties and grandparent standby reuse. Remotely
  collected telemetry needs its own decision under the privacy
  [invariants](../AGENTS.md#invariants).
- [ ] **Public Demo room acceptance.** Verify invite-only discovery and entry
  on the deployed public Demo. Measure anonymous admission and persisted
  identity growth at the service boundary.
  [Local package control](./verification-status.md#current-evidence)
- [ ] **Physical camera orientation.** Check portrait capture on a phone through
  Native and pooled Browser paths. Compare the orientation of the source and
  the decoded viewer picture after a device rotation.
- [ ] **Two-App connection failure.** Correlate the reported failed attempt's
  actual source/viewer endpoints, App control state, Native session generations,
  STUN observations and ordinary/enhanced ICE outcome. Two open Apps do not
  establish that their Native endpoints participated in the media route. The
  beta.120 phone snapshot has authenticated App control but no phone Native
  endpoint; trace its retirement and automatic return. Retest helper association
  over the authenticated App socket and after a rejected binding. The earlier
  Windows snapshot also contains actual Native-to-Native attempts without peer
  replies, which remain a separate transport investigation.
  A separate beta.120 Windows report confirms both Native endpoints and twice
  stops enhanced preparation because one UDP socket observes different mapped
  IPv4 addresses; ordinary ICE also has no consented nomination. Retest that
  network with the repaired preparation path, which retains all observed
  endpoints on their original sockets and checks each target's response.
  Beta.124 predates the repair. Ordinary ICE still owns final nomination;
  the field export lacks the failed pair's candidate checklist.
- [ ] **Browser window selection stalls.** Reproduce manual selection
  of another Chrome window on the reporting machine, including window audio.
- [ ] **App source selection fails or disconnects.** On the reporting platform,
  capture the failed source request's elapsed time and outcome. If App control
  disconnects during webpage selection, capture its first close diagnostic to
  distinguish a control failure from a picker timeout or enumeration failure.
  On Android, verify request-scoped system selection on the matching package:
  rejected admission, cancellation with the picker open, and a cancelled
  request's delayed intent while another selection is pending.
- [ ] **Member-video viewing on the reporting network.** Verify the authorized
  source with the updated App and Browser on that network. Record the selected
  player and sharing mode, then locate any remaining source-access or delivery failure.
  [Member-video controls](./verification-status.md#current-evidence)
- [ ] **No media with a weak site and strong source.** Capture the
  affected peers' source limit, selected route and first received media on
  independent networks. The [three-browser control](./research/network-lab.md#screen-capacity-with-an-unreachable-first-viewer)
  measures how a prior viewer's pending assignment occupies a source slot.
- [ ] **Shared-screen blur, stalls and Native performance.** On the affected
  setups, correlate capture, conversion, encoding, applied quality, selected
  route and received, decoded and presented frames during an actual episode.
  For the low-upload report, compare the pair estimate, source audio and actual
  video grant on the same output and interval. Local preview is not remote
  output. Compare normal load and contention.
  [H.264 controls](./research/network-lab.md#hosted-h264-with-two-viewers)
- [ ] **Windows H.264 format changes.** Verify hardware output renegotiation on
  the Intel setup reported in [#452](https://github.com/TNTcraftHIM/Piik/issues/452).
  Injected notifications are separate from driver-generated changes.
- [ ] **2.x periodic brief picture stalls.** With a particular Host or Viewer,
  clear playback pauses for less than half a second every few seconds or tens
  of seconds and skips several frames. Compare existing sender, relay and
  receiver timing, frame dimensions and repair counters to find the cause. An
  observed loss of about 2% is not yet correlated with the stalls.
- [ ] **Windows shared sound only works with process exclusion.** One setup
  needs any process excluded for viewers to hear sound on beta.29 and works
  normally on beta.25. Compare default-endpoint packets and queue/output progress
  with process loopback on that setup. For [#534](https://github.com/TNTcraftHIM/Piik/issues/534), record the application's
  playback endpoint and capture result before and after first using exclusion.
  The [output-routing control](./research/media-fidelity.md#windows-output-routing)
  reproduced the contrast on an alternate endpoint. Each setup still needs its own trace.
- [ ] **Host UDP errors and blurry viewing.** A Host repeatedly prints Windows
  network-unreachable error 10051 while a friend views a blurry picture.
  Identify whether the errors affect the selected media path or other ICE
  candidates, and correlate receive resolution with network and encoder
  budgets. The removed-local-address repair has no matching control for this
  report.
- [ ] **Mobile reconnect report.** Identify the actual Browser RTC setup
  error or socket-close cause on the reporting phone, where the site reconnects
  while waiting for a shared picture.
- [ ] **3.0 viewing remains at 60 fps above the requested setting.** Collect the
  actual capture source, applied resolution/frame rate and receiver counters for
  the reported path. Compare capture, encoded, received and decoded cadence;
  identify the displayed statistic. Controlled worker measurements stay in the
  [encoder assessment](./research/webrtc-encoder-pool.md#rust-worker-cadence-control).
- [ ] **3.0 Windows shared-sound noise.** One setup hears crackling in 3.0 and
  not in 2.x. Excluding the window titled Piik removes it; excluding a silent
  unrelated window does not. Its selected process identity is unconfirmed. The
  [PCM continuity correction](./research/media-fidelity.md#30-pcm-continuity)
  fixes a separate reproduced defect: verify the corrected candidate on the
  reported setup and whether intended sound remains after exclusion.
- [ ] **Blue-tinted sharing (#529).** The report has no source, codec, GPU or
  HDR/SDR details. Existing SDR conversion evidence cannot identify its cause;
  obtain a sender/receiver colour-bar or solid-colour comparison before changing
  bitrate, colour metadata or filters.
- [ ] **3.0 iOS/iPadOS room voice feedback.** With noise processing disabled on
  the phone/tablet, a computer listener reports mono sound. The beta.120 report
  specifically hears sound only on the left. Compare actual PCM channel count
  and per-channel level at capture, publication and PC decoding during the same
  attempt, with processing off and on; configured Web Audio channel counts do
  not establish the input's actual width. The shared microphone,
  two-hop relay and per-person volume paths retain stereo in controlled input.
  [Media fidelity](./research/media-fidelity.md#30-room-microphone) owns the evidence.
- [ ] **Linux capture ends after selection (#499).** Follow
  [#499](https://github.com/TNTcraftHIM/Piik/issues/499) on niri/Wayland with
  GStreamer NVENC. The Browser report records capture ending before connection
  cleanup; obtain the native capture failure to distinguish the encoder and Portal.

### Upstream and publication

- [ ] **Release mirror platform integration.** Verify a supported way to create
  the platform's Release tag or trigger its immediate synchronization during
  publication. [Mirror operations](./operations/github.md#atomgit-download-mirror) owns setup.
- [ ] **2.x: return LiveKit to an upstream pin.** Follow
  [upstream #5016](https://github.com/livekit/livekit/pull/5016). Once upstream
  supplies the allocator input Piik needs, verify recovery and remove the
  temporary replacement. [Dependency provenance](https://github.com/TNTcraftHIM/Piik/blob/eef70ffda0ffddce6aec109521ab70871e5b7c2f/internal/thirdparty/README.md#local-encoder-probe-demand)
  owns the patch and removal boundary.
- [ ] **Retire the vendored rtc-turn override.** Wait for a release with confirmed
  peer-IP permission lifetimes. Verify permission expiry, Refresh nonce rotation
  and Piik relay operation before removing the override.
  [Native dependency provenance](../crates/native/README.md#rtc-dependency)
  owns its cause.
- [ ] **Return str0m to a published release.** Verify consent, ICE restart and
  Native/Browser interoperability against the candidate version using the
  [Native dependency checks](../crates/native/README.md#rtc-dependency).
- [ ] **Return portmapper to an upstream release.** Follow
  [upstream PR #268](https://github.com/n0-computer/net-tools/pull/268), then
  verify an official release containing the repair.
  [Native dependency provenance](../crates/native/README.md#rtc-dependency)
  owns the temporary pin and removal procedure.
- [ ] **GNOME cancellation cleanup submission.** Submit the independently
  verified Mutter repair when GitLab authentication is available, under the upstream
  contribution rules. The
  [network design](./research/channel-network-design.md#implementation-boundary)
  owns its cause and validation; Piik does not bundle a compositor fork.
- [ ] **2.x: return Pion to an upstream pin.** Follow
  [upstream #3668](https://github.com/pion/webrtc/pull/3668), now merged into
  `next` for v5. Wait for an equivalent v4 backport or release before replacing
  the current v4 dependency. Then verify the receiver and forwarding
  controls and remove the temporary replacement. [Dependency provenance](https://github.com/TNTcraftHIM/Piik/blob/eef70ffda0ffddce6aec109521ab70871e5b7c2f/internal/thirdparty/README.md#pion-h264-profile-matching)
  owns the patch and removal boundary.

## Next

- [ ] **Shared interface refinement.** Verify platform text selection and Copy,
  and screen-reader feedback, through the touch message and share controls on
  physical phones. Keep these refinements separate from the functional candidate.
- [ ] **Native proxy platform acceptance.** Verify the supported environment
  proxy routes on the matching Linux and Android packages. Windows signaling,
  media reads and App-owned listener controls have passed; the
  [runtime reference](../crates/server/README.md) owns supported settings.

- [ ] **Push-to-talk release behavior.** Compare the existing post-release
  transmission tail and click ramp with immediate gating before changing what
  speech is sent after key-up or focus loss.
- [ ] **Desktop background presentation.** Verify packaged Windows tray use during
  active sharing and voice, including background playback.
- [ ] **Diagnostic downloads from linked pages.** Reuse the platform download
  flow used by the local launcher when a linked room page exports an App report.
  Preserve scoped App collection, partial-report feedback, cancellation and
  download outcomes; the remote page must not gain read access to the archive.
- [ ] **Packaged App public invitation acceptance.** Use the packaged App and
  a real Quick Tunnel from an independent Viewer network. Verify that the new
  invitation admits a Viewer after explicit replacement and that the local room
  continues through an unexpected tunnel exit.
- [ ] **Quiet topology improvement on independent networks.** Establish what endpoint resource
  evidence pauses growth or releases standby. Measure forwarding cost,
  silent relay loss and control recovery on
  independent networks, including effects on already-playing viewers.
  [ADR-0018](./adr/0018-quiet-topology-improvement.md)
- [ ] **Remote-writer route continuity.** Measure writer round-trip time and
  cold repair on independent networks. The
  [local writer control](./research/topology-improvement-design.md#room-writer-turn-cost)
  found no history scan or persistent write during route turns. Any proposal
  to continue new room grants while its writer is offline must define their
  revocation and lifetime separately from physical-pair reuse.
- [ ] **Prepared-path migration after TURN.** Extend the verified Native
  transport handoff to full App signaling and independent networks. Correlate
  selected-path traffic with picture and sound continuity. A candidate of
  unknown provenance counts as preparation, not as a claim that the path is
  direct.
- [ ] **Physical keyframe acceptance.** Check Android codec initialization,
  requested keyframes and rebuilding with the longer interval. Extend the
  Windows hardware control beyond the tested NVIDIA encoder and short sequence.
  Compare admitted input and actual output around forced frames and codec priming.
  Complete Android output-buffer acceptance across supported API levels using
  the corrected dequeued-size binding. [Binding provenance](../crates/native/README.md#android-ndk-binding)
- [ ] **Rust formatting and diagnostics.** Apply a mechanical format pass as
  its own change and review actionable Clippy findings by owner.
- [ ] **3.0 documentation ownership.** Review remaining research files that
  differ from their 2.x copies. Keep differences current readers or code still need.
- [ ] **Managed one-click deployment.** Validate an ordinary Piik room and data
  recovery on a persistent hosting target. The
  [deployment assessment](./deployment.md#managed-one-click-hosting) distinguishes
  a full Server from a Vercel-hosted frontend that still needs an external Server,
  and its [Fly.io candidate](./deployment.md#flyio-candidate) lists what
  acceptance requires.
- [ ] **Field-test same-room screen recovery.** On restricted networks,
  compare [on-demand relay](./research/channel-network-design.md#idle-room-peers-for-delivery-recovery)
  under the [forwarding model](./research/channel-forwarding-plan.md)
  after model review. Measure first picture, recovery when a peer leaves, load
  on an existing call and the cost of finding a path through two idle peers.
- [ ] **NAT field coverage.** Measure difficult physical networks and sustained
  concurrent use. [Random-mapping and linear-extension controls](./research/nat-traversal.md#random-mapping-collision-control)
  Compare parallel surveys and search budgets under the same preparation deadline
  before changing the accepted limits.
  Package the corrected survey client. Verify same-IP filtering separately
  from cross-IP mapping.
  Evaluate the isolated allocator proposal against held-out per-destination
  mappings, including burst allocations and missing observations, using the
  [authenticated kernel control](./research/nat-traversal.md#authenticated-window-comparison).
  The [field survey](./research/nat-traversal.md#field-survey-and-search-order)
  proposes a pool made between two observations, published as a window per
  address. Establish its benefit on independently measured mappings before
  changing the production search order. Compare per-public-IP prediction with
  exact observed endpoints under one total probe budget; score complete tuples
  on unseen destinations before revealing their chosen public address.
  Run a physical pair across
  a network with a counter per destination on the present search order and
  default servers. Measure partial-observation recovery and the defaults from several
  regions. Then compare a wider bounded set that keeps each request's index
  and treats a step across a gap as unknown.
  [Allocator controls](./research/nat-traversal.md#allocator-prediction-controls)
  Verify interface-scoped mDNS candidate resolution before adding a resolver.
  Define optional Server-port STUN exposure and authenticated ICE dispatch before
  adding a discovery responder to its existing socket owner.
- [ ] **Browser content and pool tradeoffs.** Compare text/motion hints through
  the actual startup, clone and pool paths. Compare pooled and ordinary
  Host/relay delivery at matching quality, separating sender encoding from
  receiver and measurement cost.
  Verify received-encoding reuse through the existing output owner, including
  compatible payload mapping, keyframe recovery and source retirement, before
  turning the isolated legacy-API H264 proof into a product path.
- [ ] **Native representation selection.** Compare forwarding an available
  lower layer with encoding full-size output at the granted rate, on the
  existing encoder grants. Measure readability, cadence and resource cost.
- [ ] **Native GUI recovery acceptance.** Complete Windows WebView checks in
  both negotiation roles with the matching App. Reuse the
  [SDK and runtime controls](./research/nat-traversal.md#native-ice-disconnection-and-send-consent)
  for send-consent expiry, input release and branch recovery.
- [ ] **Shared-link website coverage.** Extend actual website and official
  embedded-player coverage toward VideoTogether's playback coverage. Verify
  source-issued media grants, supported commercial live sources, target Browsers
  and cross-network delivery. Trace observed responses through frame association
  before extending discovery. Verify provider restoration in the matching App
  and explicit audio selection on a real page with multiple AAC tracks.
  Retry girigirilove when its original player is accessible: a
  region-unavailable redirect blocked the supplied one.
  [Playback and authority boundaries](./research/channel-network-design.md#synchronized-video-sources) ·
  [Website evidence](./verification-status.md#current-evidence)
- [ ] **3.0 Native platform acceptance.** Verify physical Android capture and
  media-path recovery,
  live codec controls on Android and the other desktop capture paths,
  and the Windows WebView entry with physical microphones
  and cameras. Check owner entry through the matching App's launcher, terminal
  and automatic startup. Investigate the observed WebView renderer exit during room
  navigation. Exercise macOS Quit, Dock/Finder return, permissions, physical
  capture, sound and input. Verify Linux hardware encoding and physical sound,
  and complete the remaining Linux distribution OBS checks. Verify the App
  source picker and Browser sharing on Cinnamon/X11 without a ScreenCast portal
  backend before deciding the native capture support scope.
  [#552](https://github.com/TNTcraftHIM/Piik/issues/552) ·
  [Device evidence](./verification-status.md#device-evidence-boundary) ·
  [Local OBS input](../crates/server/README.md#local-obs-input)
- [ ] **Enhanced microphone suppression on physical devices (#518).** Compare
  matched-level voice clarity, acoustic echo and mobile runtime cost for the
  optional RNNoise mode.
  [Microphone assessment](./research/media-fidelity.md#stronger-microphone-suppression)

## Held By Owner

- [ ] **Browser/App pairing codes.** The owner declined a separate
  first-connection pairing step. App discovery is automatic and approval is
  per site.
- [ ] **Non-Web desktop interface.** The graphical status-window proof and a
  native widget rewrite stay out of the desktop product.
  [Runtime assessment](./research/cross-platform-client-runtime.md#30-windows-native-entry-prototype)
- [ ] **Automatic room-voice exclusion from Native display sound.** Deferred.
  Browser playback stays; the
  [playback/AEC boundary](./research/channel-network-design.md#implementation-boundary)
  owns the design constraints.
- [ ] **iOS native App.** Paused in favor of Browser use. The isolated
  implementation stays on `feat/ios-client`.
- [ ] **Additional collaboration cursors.** Deferred. Remote control uses the
  shared system mouse, with no multi-cursor or pointer-ownership display.
- [ ] **Persistent-loss estimator replacement.** Deferred. Piik keeps mature
  congestion control and accepts quality reduction under sustained high loss,
  because the controls rejected a reference guard and a longer averaging
  window as a complete repair. Concrete accounting or recovery defects remain
  ordinary bug fixes.
- [ ] **2.x remote control across multiple screens.** Deferred. Remote input
  is bound to one process-wide source.
- [ ] **32-bit Windows/Linux Apps.** Deferred. There is no package or website
  option.
- [ ] **Windows ARM64 App.** Deferred. Windows downloads are x64-only.
- [ ] **Alternative public-invitation providers.** Deferred. Public
  invitations use Cloudflare Quick Tunnel. The [provider assessment](./research/cross-platform-client-runtime.md#alternative-invitation-providers)
  owns alternatives and tradeoffs.

## Parked Product Work

A short room-code locator remains a separate product decision.

- **First-Join pacing.** Reopen only on an observed admission burst that closes a room writer; review
  the directory visibility and synchronization contract before adding a queue.
- **NDI (#535).** Assess NDI through the existing
  OBS/DistroAV-to-WHIP input before considering another native dependency.
- **VP9/SVC (#530).** Additional coding forms need a concrete interoperability
  and resource decision alongside the active codec assessment.
- **Native H264 scene-change latency.** Revisit an encoder or SDK improvement
  that reduces coded-frame bursts while preserving quality and live recovery.
  [Encoder assessment](./research/webrtc-encoder-pool.md#h264-burst-and-recovery)
- **Keyframe request spacing.** Measure repeated receiver requests against
  existing output deduplication before adding a minimum interval that could delay recovery.
- **Server TCP media candidates.** Verify pinned SDK framing, Browser
  interoperability and integration with the existing pair owner before proposing
  a transport option. A TCP protocol enum alone does not establish support.
- **Virtual gamepads beyond Windows.** Verify Linux desktop permissions and
  physical game recognition. macOS virtual HID needs an entitled App and SDK/runtime
  checks. [Co-play assessment](./research/room-interactions.md#remote-co-play)
- **Platform output.** A registered receiver may act as an ordinary Viewer after
  the [platform-output gate](https://github.com/TNTcraftHIM/Piik/blob/v2.8.2/docs/research/platform-output.md) passes.
- **Additional languages.** Review complete community translations with
  rendered UI through the
  [translation guide](./guide/translating.md).
- **Windows code signing.** Revisit when a trusted signing service is available;
  sign executables before archive checksums. Signing does not guarantee the end
  of antivirus cloud scanning.
- **macOS distribution signing.** Developer ID signing and Apple notarization
  need an Apple Developer identity. [#489](https://github.com/TNTcraftHIM/Piik/issues/489)
  reports first-launch blocking; the troubleshooting guide provides a scoped
  opening procedure, not a signing fix. Verify downloaded bundles on a Mac when
  signing becomes available.
- **Managed Demo hosting.** Keep the existing P2P-only Demo pending a concrete
  option. [Provider assessment](./operations/website.md#managed-hosting-assessment)
- **Phone as a Host microphone.** Revisit only for a concrete use case that
  justifies the [pairing and input boundary](https://github.com/TNTcraftHIM/Piik/blob/e79e658d5f2430e2b40534b1dfe20b2d20d344b0/docs/research/camera-and-microphone.md#phone-microphone-assessment).
- **Mobile controlled endpoints.** Separate scope from desktop keyboard/mouse
  control and desktop co-play.
