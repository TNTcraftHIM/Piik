# Current TODO Ledger

This ledger holds unfinished work and the owner's holds.

Prioritize reproducible failures in startup, room access, conversation, media,
recovery and shutdown. Track 2.x fixes on the maintenance line.

## Now

### 3.0 maintenance

- [ ] **Self-hosted tunnel addresses.** Let a host choose an independent
  tunnel server and share a stable HTTPS origin per channel. Verify entry, chat and
  reconnection with Quick Tunnel unreachable on both sides. Check separation
  between channels, credential rejection, permanent retirement, App restarts
  and tunnel server restarts. Keep existing addresses and Quick Tunnel available.
- [ ] **Room communication under load.** Monitor creation, invitations and
  voice during sharing. Include simultaneous private-room joins and changes
  to access during a share. Separate server queue age, the lightweight host's
  response and actual playback. Extend the [repeated room update checks](./verification-status.md#current-evidence)
  to live media and slow receivers. Measure retained memory and encoding
  cost with mixed clients, images and large rooms. Check the cost of
  saving a new profile as the number of offline rooms grows.
- [ ] **Restart under load.** Extend the [one-CPU call recovery checks](./verification-status.md#current-evidence)
  to separate networks and slow receivers. Check the spread of automatic
  retries across clients and immediate manual retry under packet loss.
- [ ] **Concurrent media setup.** Check WebKit on a device with WebRTC.
  [Current coverage](./verification-status.md#current-evidence)
- [ ] **Mobile entry and viewing.** On an affected iPad, separate HTML delivery,
  script startup, browser support and channel admission. Check the first
  picture and message history independently on iOS browsers after reconnecting.
  On the 2.9 maintenance line, trace an Android viewer whose App connects to
  the page while the upstream remains in preparation without media.
- [ ] **Windows startup and capture.** Retest on a machine reporting
  `E_NOINTERFACE` at startup and failing to create capture items for both
  displays and windows. Compare the WebView2 version and the capture
  operation's HRESULT with the corresponding Windows event, if available.
  On runtimes that can create a window but cannot load the launcher,
  verify a route to the system browser from the update prompt.
- [ ] **Two irregular mappings.** Compare both endpoints' preparation results,
  received datagrams and selected media path on separate networks. Distinguish
  working local preview connections from a successful remote picture.
  Match both reports by pair and grant before attributing an early stop
  to the network. Check each local connection's stop reason against its task
  outcome and the path that actually carried voice or video.
- [ ] **Distribution.** Check that the maintenance release retains the feature headline on both
  release pages and in the website history. Reconcile the repository
  descriptions with the public introduction. Ending 2.x maintenance is not decided.
- [ ] **Recovery reports.** Check a restart after a normal call and after
  a process exit on physical Android and Windows devices. Verify automatic
  history inclusion and address redaction in the downloaded report.
- [ ] **Room interface.** Check the first join, an open side panel, the App
  prompt and the member card with long names, roles and active media.
  Compare narrow layouts and desktop text scaling. Check the divider against
  the panel edge when the App toolbar shows the full authorization action.

### Engineering and delivery

- [ ] **macOS first launch (#601).** On an Apple silicon Mac, download the
  arm64 ZIP in a browser, extract it and keep the quarantine attribute intact.
  Verify the bundle signature and record the first Finder launch prompt and
  outcome on the reported macOS 27.2 setup. Check bundle integrity separately
  from Gatekeeper approval. An ad hoc signature supplies neither Developer ID
  nor Apple notarization.
- [ ] **Windows capture cadence.** Compare the [low capture rate](./verification-status.md#current-evidence)
  on a physical display and a virtual display with the same moving window.
  Check the system capture rate before attributing losses to encoding or delivery.
- [ ] **Windows send pressure during sharing.** Repeat the matched Windows to
  Android run with the current Auto codec policy and UDP buffer change. Compare
  selected-path send errors, per-layer rates, incoming loss and visible freezes
  through a route change. A larger OS buffer absorbed a synthetic burst. The
  sustained case still needs an end-to-end measurement.
  [Evidence](./verification-status.md#current-evidence)
- [ ] **Diagnostic field coverage.** Extend the
  [matched local lifecycle](./verification-status.md#current-evidence) to
  retained preparation grants and independent network paths.
  Correlate terminal flow/publication statistics with observed presentation.
  Distinguish unavailable measurement from zero and transport from presentation.
  Field-test the retained voice element play rejection and subsequent
  retry/playing outcomes; received audio does not establish audible output.
  Network-path history does not identify an OS network switch: the existing
  interface watcher ends with initial ICE gathering, and Wi-Fi-to-hotspot can
  remain Wi-Fi. Keep that evidence boundary explicit rather than infer access type.
- [ ] **Android AVC profile compatibility.** Retest the two beta.135 handsets
  that produced incompatible High-profile keyframes. Provider configuration
  and local first-frame admission now use the requested profile. The correction
  produced Constrained Baseline SPS and progressing local and independent
  Browser presentation on API 35 x86_64 with software MediaCodec; the affected
  hardware encoders remain unverified.
- [ ] **3.0 field feedback.** Collect reports with the exact Windows App,
  Linux Server and Android versions. Prioritize first
  invitation, actual picture and voice, continued use and attachment access.
  Reproduce reported failures at their owner; the [existing checks](./verification-status.md)
  do not need repeating unless affected code or conditions change.
- [ ] **Automatic encoding under load.** Field-test compatible H264/VP8
  selection, provider-failure fallback and quality adaptation under sustained
  load on Windows, Android, Linux and macOS. Account for estimator warm-up and
  worker replacement when interpreting processing feedback. Verify resize
  continuity on physical Android MediaCodec providers and correlate the selected
  output's encoding lifetime and limitation durations through macOS resizing.
  [Existing load controls](./research/webrtc-encoder-pool.md#rust-worker-cadence-control)
  Field-test the corrected encoded-frame queue under sender backpressure.
  Extend per-output compatible delivery for large H264 frames to real OBS
  cadence, other adapters and independent networks. Compare encoded frame
  sizes and presentation gaps without changing a viewer's receive buffer.
  Field-test external-video conversion across quiet scenes and rate changes
  with the corrected SDK demand path. Keep measured ingress, exploratory demand
  and encoder allocation distinct.
  [Receive boundary](./research/webrtc-encoder-pool.md#large-h264-reassembly) ·
  [Local delivery evidence](./verification-status.md#current-evidence)
- [ ] **OBS WHIP frame stalls.** Isolate the reproduced 4K
  playback stalls. With the same encoded pictures and timestamps, vary only
  submission timing after large pictures. Correlate final sends, decoding and
  presentation by RTP timestamp. Preserve reference chains, rate recovery and
  interactive latency. Receiver queue sizes do not define a sender limit.
  Distinguish startup and switching back to original video from sustained
  playback. Recheck the reported 1080p60 case separately.
  [Queue policy](./research/webrtc-encoder-pool.md) ·
  [Playback evidence](./verification-status.md#current-evidence)
- [ ] **Additional codecs from actual demand.** Follow up manual AV1/HEVC
  acceptance on macOS and HEVC on a capable Android sender and receiver.
  Extend the verified Android software
  AV1 selection and live return to Auto to physical providers,
  using mature encoders and actual platform capabilities, with a compatible
  software path where hardware is unavailable. Field-test the selected AV1 or HEVC family on additional Windows
  capture adapters and receiving browsers. Extend the
  real-feedback trial observations to difficult networks, preserving the
  compatible picture and independent audio when a candidate loses its allocation.
  Preserve the distinction between trial withdrawal and an exhausted overall
  allocation; transient pauses and post-promotion recovery remain to be assessed.
  [Android evidence](./verification-status.md#windows-and-android)
  Compare the switching viewer's selected picture, handoff gap and visible
  detail with compatible-only playback under constrained uplink contention.
  Check that a low or falling allocation which prevents candidate presentation
  leaves compatible playback and audio progressing.
  Prove decoder failure separately from queued or priming
  frames before choosing a fallback; keep experiments outside the candidate.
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
- [ ] **Transparent encoding choices.** Field-test the shared format and
  execution controls against actual platform capabilities and live fallback.
  Compare receiver decoding cost and sustained presentation for manually
  selected codecs under matched input.
- [ ] **Native preparation resource policy.** Establish the Pool socket allowance
  from measured process resources and validate the DNS, classification and
  active-check windows, including late-starting wider-survey sockets.
  Extend the Linux resource controls to other supported runtimes and independent
  networks. Keep new mappings, traffic on existing mappings, authenticated
  completion and delivered media separate.
  [Preparation controls](./research/nat-traversal.md#random-mapping-collision-control)
- [ ] **Current candidate priority: NAT connectivity.** Field-test scoped
  preparation regrant on retained pairs across signaling
  recovery and the first attempt after a network change, preserving the working
  RTC and current demand.
  Field-test the locally verified direct-pair retries, repeated media trials and
  receiver-proved handoff from Server forwarding, including shared-pair demand
  and retirement.
  Retain the playing route until receiver proof accepts an alternative.
  Correlate the fresh retained-socket mapping observation with selected-path
  recovery and actual media on independent networks.
  Field-test the corrected usable STUN reply admission and later-starting survey
  sockets' observation lifetime. Keep prediction-age policy with preparation
  resource research, without adding an outer connection deadline.
  Verify relay discovery
  and early relay preparation on independent networks and during concurrent
  activity demand. Field-test initial ICE retirement with finite candidate work,
  including results queued for the original RTC. Identify proxies and
  tunnels in regional reachability measurements. Trace the reported sequential streamless Browser attempts
  against standby admission, activity demand and the App's own preparation.
  Collect actual-pair results for multi-address Pool/Search in the field, preserving early known endpoint checks when the additional pool is
  still preparing or cannot be allocated. Correlate selected prepared paths
  with decoded media and compare first-picture timing; these are field
  acceptance outcomes.
  Find why a same-egress Android run received STUN replies and no peer
  datagrams.
  For the reported Linux Browser ICE failures beside working IPv6 viewers,
  compare both endpoints within the failed attempt's collection window before
  attributing the failure to a NAT mapping class or changing the probe budget.
  For the beta.136 campus Windows-to-cellular App failure, correlate the phone's
  App/page linkage, assigned media path and candidate signaling with the
  computer's Native preparation attempt, applied answer and subsequent ICE
  failure. The computer's working local preview and terminal
  candidate statistics do not establish the remote failure's cause.
  Field-test retained-endpoint checks for Named/Irregular and
  Irregular/Irregular with both peers updated. Separate prepared IPv4 success
  and receiver presentation from ordinary IPv6 recovery. The beta.136 export
  does not identify the network-switch instant or the remote filtering rule.
  Exercise physical network handoff, including Android, with signaling alive:
  positively removed source addresses should retire their preparation while
  valid delayed work continues, using the existing retry owner.

### Reports awaiting field reproduction or retest

- [ ] **Demo starts at low resolution.** The first share can stay blurry
  until the same source is shared again. Compare capture dimensions, selected
  encoder output, received layer and rendered size across both starts, with
  the same viewer and source. Check whether the first session ever recovers
  without intervention.
- [ ] **Cursor trails on a shared display.** Compare the same moving pointer
  in the source, local preview and received picture at matched frame rates.
  A Windows Browser sender reported frequent keyframe requests on H.264,
  but the receiving decoder and the point where the trails begin are unknown.
- [ ] **Subscribed without a picture.** In 3.0.0 a Windows pair applied the
  remote candidates but never established a media route in three attempts.
  Correlate the channel's eligible paths with both endpoints before changing
  transport timing. A second subscriber in a different channel saw a similar
  symptom without matching sender evidence.

- [ ] **Room writer replacement during sharing.** Identify what replaces the
  host's room binding when the reported Windows session loses its picture.
  Viewer reports show the same room recovering with a new writer binding;
  they do not establish whether pressing the Windows key or stopping capture
  triggers that replacement. Correlate the host's connection and room-host
  lifecycle with publication retirement. Verify continued room selection after
  recovery separately from continued sharing.
- [ ] **Required-server H264 freezes.** Reproduce the beta.129 hosted-channel
  report of periodic freezes with 1080p60 H264 through required server transit.
  Correlate incoming pictures, forwarding waits, keyframe requests and receiver
  presentation on the same video layer. The supplied timing aggregates do not
  establish whether the SRTCP warning causes a freeze or accompanies recovery.
- [ ] **Android local room commands time out.** The beta.129 Browser report
  records two `create_room` timeouts; its later snapshot shows the channel and
  App helper ready. It lacks the hosting mode and command send/receipt/reply
  timing. Correlate those stages on the reporting handset before attributing
  the wait to Native registration or Domain handling.
  Compare process restart with preserving data before attributing the reported
  recovery after clearing App data to storage. Earlier beta.120 browsing and
  voice commands also timed out; these commands use the channel WebSocket,
  independently of the failing same-device RTC pair.
  The reporter tried Edge and the device browser. The separately reported
  public-address wait still lacks App-side tunnel evidence.
- [ ] **Android App approval and report delivery.** Retest beta.120's approval
  wait with the saved approval state after cancellation, and locate the reported
  export HTTP failure using the fallback report and Native save-task diagnostics.
  On beta.129 the full export remained pending until the reporter chose the
  page-only fallback. Use the popup-open and report-handoff events in a newer
  build to locate that wait independently of the two room-creation timeouts.
  The separate Windows report recorded public-name and Browser STUN lookup
  failures, and local Native capture produced a picture.
- [ ] **Native remote control interruption.** Retest the abrupt beta.120 control
  endings with the corrected transport. The source export records input-binding
  loss before consent ends, but does not identify the initiating endpoint.
  Correlate the release reason and controller transport when reproducing;
  transient send-buffer growth alone must not close a usable input channel.
  Confirm that a source-only connection loss ends the controller's old input
  session and leaves a fresh control request available after recovery.
- [ ] **2.x invitation and viewing failure (#583).** The public-address
  allocator returned HTTP 429. A later viewing retry entered the room and was
  still checking its P2P path when exported; the original disconnection is not
  recorded. Direct further NAT testing to 3.0 or suggest a virtual LAN.
  Further 2.x network investigation is deferred while the 3.0 mainline converges.
- [ ] **Android 2.x screen picker waits (#582).** Trace one failed ColorOS /
  Edge attempt across browser handoff, App request admission, system consent
  and capture-service startup using the correlated permission stages in the
  browser diagnostic report. The reporter identifies ColorOS 16.0.5 and says
  the system consent window never appeared. Locate the missing handoff before
  consent; the reporting device has not been retested with the candidate.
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
  physical capture on the reporting setup. If the exit recurs, restart and
  export the previous session to identify its last recorded failure.
  For the reported AMD setup, distinguish opening the window list and
  generating thumbnails from selecting a source and starting capture.
  The overnight sharing failure is a separate
  report: identify which live resource stopped.
- [ ] **iOS synchronized playback.** Verify ManagedMediaSource admission on the
  reported iPhone 11 and periodic stalls on iPhone 17 Pro Max. Record actual
  format, playback mode, reads and seek events. Check element-volume
  restrictions against audible output.
- [ ] **App entry and invitation feedback.** Verify first approval without a
  page reload and stable App feedback on the reporting public site.
  On the beta.125 phone that waits for Open and bookmarks while a laptop opens
  the same invitation over Wi-Fi, trace Open from the launcher to the App and
  remote probe. Test the shared Android verification handoff, local command
  progress and full App export during the wait. Check whether synchronous
  certificate verification blocks the affected operation.
  [Android verifier issue](https://github.com/rustls/rustls-platform-verifier/issues/264)
  Locate beta.120's reported minutes-long Open request before the temporary-address
  error. The source probe's five-second timeout does not cover the whole launcher
  operation; correlate the saved Open timing, Browser timing and the same
  device's ordinary-browser result. The error alone does not establish expiry.
  Field-test direct entry after host and App restarts for self-signed HTTPS IP
  invitations on the reporting devices, including the Native connection.
  Field-test [external addresses with frp](./guide/frp.md) and reverse proxies
  without NAT loopback or with custom health check routing on separate networks.
  Retest the reported Cloudflare startup exit using the new diagnostic stage
  on the affected network. For error 1033 after sharing starts, correlate
  the connector's last registration and exit with capture and room state.
  Field-test the four initial Quick Tunnel attempts on the reporting networks
  with and without a provider delay. Check the extended wait after the fourth
  HTTP 429, including cancellation, restart and reset after success.
  Compare a stable static client and a temporary signaling entry with
  [forwarding the entire page](./research/cross-platform-client-runtime.md#localhostrun-probe).
  Measure first load, admission, refresh, late joins and recovery after the
  entry expires on independent networks. Verify how clients without a direct
  path reconnect and how a self-hosted channel stays independent.
  Prepare matching final 2.x packages for the next maintenance release, including
  the input fixes in [#579](https://github.com/TNTcraftHIM/Piik/pull/579) and the
  verified allocation-429 backport in [#584](https://github.com/TNTcraftHIM/Piik/pull/584).
  Both 2.x and 3.0 have recorded failed first allocations;
  existing failure-selected reports cannot compare their first-attempt success
  rates. Use complete per-attempt records, including success and cancellation,
  to distinguish first-request refusal from refusal after child restarts.
  The independent lifecycle reviews found serial acquisition; the provider's
  creation quota and cooldown remain undocumented. Keep allocation failures
  separate from edge registration and manual address checks, and verify the
  invitation panel exposes the existing retry state and cancellation.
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
  Correlate audience joins and departures with the sharer's buffer waits,
  changes to the shared clock and upstream route, and segment delivery to
  existing viewers on a constrained link.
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
- [ ] **Two-App connection failure.** Correlate the reported failed attempt's
  actual source/viewer endpoints, App control, Native generations, STUN results
  and ordinary/enhanced ICE outcomes. On the beta.120 phone with App control
  but no Native endpoint, retest retirement, automatic return on readiness and
  helper association after rejected binding. Trace the separate Windows
  Native-to-Native attempts without peer replies. On the Windows network where
  one socket observed multiple mapped IPv4 addresses, retest the repaired
  preparation path, check each target on its original socket and collect the
  failed pair's checklist through ordinary ICE nomination.
  [Field survey](./research/nat-traversal.md#field-survey-and-search-order)
- [ ] **Browser window selection stalls.** Reproduce manual selection
  of another Chrome window on the reporting machine, including window audio.
- [ ] **App source selection fails or disconnects.** On the reporting platform,
  capture the failed source request's elapsed time and outcome. If App control
  disconnects during webpage selection, reuse the first-close evidence from the
  webpage source-selection item above to distinguish a control failure from a
  picker timeout or enumeration failure.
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
  while waiting for a shared picture. On the phone that returned from the
  background to a still-running share, verify that the original screen
  resumes once, without a stale waiting card or a manual rejoin.
- [ ] **3.0 viewing remains at 60 fps above the requested setting.** Collect the
  actual capture source, applied resolution/frame rate and receiver counters for
  the reported path. Compare capture, encoded, received and decoded cadence;
  identify the displayed statistic. Controlled worker measurements stay in the
  [encoder assessment](./research/webrtc-encoder-pool.md#rust-worker-cadence-control).
- [ ] **Voice crackling under game load (#597).** Start with two Browser
  participants and enhanced suppression enabled. Listen at the receiver
  before and during a game on the affected laptop. Repeat with the sender
  in the App WebView and with default processing in each runtime. Compare
  audible gaps with audio processing time, packet loss and playback stalls.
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
  not establish the input's actual width.
  [Controlled stereo input](./research/media-fidelity.md#30-room-microphone)
- [ ] **Linux capture ends after selection (#499).** Follow
  [#499](https://github.com/TNTcraftHIM/Piik/issues/499) on niri/Wayland with
  GStreamer NVENC. The Browser report records capture ending before connection
  cleanup; obtain the native capture failure to distinguish the encoder and Portal.

### Platform and independent-network acceptance

- [ ] **App path-preparation field acceptance.** On independent networks, verify
  preparation feedback through App-assisted viewing, Native voice relays and
  file-only App pairs.
  Correlate the displayed result with the selected path and actual playback.
- [ ] **macOS quit confirmation.** Verify the AppKit confirmation, reachable
  Dock entry and continued operation in the background, remembered Background/
  Quit and restoring Ask, explicit exit and system termination in the packaged App.
  Reopening from Dock or Finder should return to the existing launcher.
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
- [ ] **Public Demo capacity.** Compare peak traffic with the
  [isolated recovery test](./verification-status.md#current-evidence).
  Bound the management inventory in the initial and resumed Welcome and
  subsequent State messages. Measure owner pages and Server connections
  before and after writer registration, with both hosting modes. Evaluate
  paging the removable room list on demand while preserving access to
  offline rooms, deletion retries, hosted room recovery and older clients.
  Time the queue, directory encoding, SQLite commit, delivery and first
  usable media separately. Check smaller directories with
  many simultaneous reconnects and compare grouped commits if durable
  writes still dominate. Check recovery after power loss and other platforms
  against the [Windows upgrade evidence](./verification-status.md#current-evidence).
- [ ] **First Browser peer.** Measure cold invitation opens, early offers,
  chat responsiveness and time to first media on mobile WebViews and
  Safari. Check the [standby path](./research/channel-network-design.md#one-owner-for-actual-connections)
  when a call or transfer starts immediately.
- [ ] **Physical camera orientation.** Check portrait capture on a phone through
  Native and pooled Browser paths. Compare the orientation of the source and
  the decoded viewer picture after a device rotation.
- [ ] **Android landscape margins and media fullscreen.** On physical Android
  devices with display cutouts, verify system-bar and cutout safe areas in
  ordinary rooms, light/dark wall-color alignment across system and page themes,
  short-window edge-to-edge layout (`channel-living.css`), cutout-spanning
  media fullscreen, rotation and split-screen resizing, and Back dismissal
  (`WebViewActivity.java`, `AppWebView.java`).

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
- [ ] **Return hyper-util to an upstream release.** Follow the SOCKS5 request
  buffer correction upstream. Replace the temporary shared crate when a
  published release passes the legal-length connector regressions and Piik's
  proxy, TURN and outbound HTTP controls.
  [Native dependency provenance](../crates/native/README.md#socks5-connector)
  owns the patch and removal procedure.
- [ ] **Return str0m to a published release.** Verify consent, ICE restart,
  media-clock reports and Native/Browser interoperability using the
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

### Planned implementation and acceptance

- [ ] **Frontend responsibilities.** Split large components by responsibility,
  starting with source selection, live share controls and webpage playback.
  Keep one owner for each pending action. Check cancellation, source changes
  and closing a panel while an action is in flight.
- [ ] **Frontend cleanup and single ownership.** Trim unreachable branches in
  `self-check.ts` (unused `checkApp` probe, unreachable launcher branch,
  threshold-excluded hints and duplicate timeout around `currentSiteResponds`);
  keep one trigger element in `LanguageControl` and return focus directly per
  APG menu-button rules without async coordination after a keyboard walkthrough;
  stop validating build constants as untrusted input in `feedback-issue.ts` and
  unify OS/browser detection across UA-CH and UA strings against real UA
  outputs; consolidate `MemberCard` onto one page-level host driven through
  `MemberCardActions`; represent recovering rooms as ordinary session rows
  instead of seven special-case branches; and retain `lastAppPort` in session
  alongside `diagnosticAppPort` instead of duplicating it on the page.
- [ ] **Windows browser handoff lifecycle.** Collapse `pending_quit`,
  `NativeQuitConfirm`, `deferred_crash` and `BrowserTarget::InitialEntry`
  across `crates/server/src/app.rs` and `crates/server/src/app_windows.rs` back
  into a single owner in `app_windows.rs`.
- [ ] **Native room maintenance permit.** Replace the dual opposing-lock-order
  maintenance paths and test-only counters in
  `crates/native/src/session/room_owner.rs` and `session.rs` with a single
  unidirectional permit.
- [ ] **Tunnel transport wrapper and passthrough write timeout.** Consolidate
  `WsIo` traits and handles in `crates/server/src/tunnel_protocol.rs`, and add
  a write timeout in passthrough mode (`crates/server/src/tunnel_server.rs`)
  when `--web-dir` is unset so slow-reading responses cannot hold
  `active.permits` indefinitely.
- [ ] **Native proxy platform acceptance.** Verify the supported environment
  proxy routes on the matching Linux and Android packages. Windows signaling,
  media reads and App-owned listener controls have passed; the
  [runtime reference](../crates/server/README.md) owns supported settings.

- [ ] **Push-to-talk release behavior.** Compare the existing post-release
  transmission tail and click ramp with immediate gating before changing what
  speech is sent after key-up or focus loss.
- [ ] **Desktop background presentation.** Verify packaged Windows tray use during
  active sharing and voice, including background playback.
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
  Verify same-IP filtering separately from cross-IP mapping.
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
  Field-test ordinary-first pooling and retained warm selections with real
  browser keyframe metadata and changing allocations, preserving the writer's
  in-flight commit and healthy incumbent.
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
  media-path recovery, and the system-WebView invitation, permissions and
  diagnostic saving on the reporting handsets,
  live codec controls on Android and the other desktop capture paths,
  and the Windows WebView entry with physical microphones
  and cameras. Check owner entry through the matching App's launcher, terminal
  and automatic startup. Investigate the observed WebView renderer exit during room
  navigation. Exercise macOS permissions, physical
  capture, sound and input. Verify Linux hardware encoding and physical sound,
  and complete the remaining Linux distribution OBS checks. Verify the App
  source picker and Browser sharing on Cinnamon/X11 without a ScreenCast portal
  backend before deciding the native capture support scope.
  [#552](https://github.com/TNTcraftHIM/Piik/issues/552) ·
  [Device evidence](./verification-status.md#device-evidence-boundary) ·
  [Local OBS input](../crates/server/README.md#local-obs-input)
- [ ] **Microphone suppression on physical devices (#518).** In Browser and App
  WebView, compare default microphone processing with RNNoise enhancement.
  Use the same speech and fan noise at matched levels. Compare residual noise,
  speech clarity, acoustic echo, processing time and mobile runtime cost.
  [Microphone assessment](./research/media-fidelity.md#stronger-microphone-suppression)
- [ ] **Local TLS files for DDNS hosts.** Evaluate whether DDNS hosts who already
  manage trusted `cert.pem`/`key.pem` files locally need a direct TLS file
  option in `piik-server` without embedding an ACME or DNS-API client.

### Non-blocking interface refinement

- [ ] **Remote control discovery, data-channel status and approval alerts.**
  Investigate why viewers sometimes see no remote-control button at all (notably
  when `RemoteControl` hides the control until the WebRTC `input` data channel
  is open or before the sharer enables remote control), make sharer/viewer
  controls discoverable (evaluate a source-picker toggle, clear labels or
  disabled explanations instead of hidden or icon-only controls), and add sharer
  approval alerts (a request cue through `channel-feedback`, a prominent
  in-room approval banner and desktop App background notifications).
- [ ] **Landscape phone sidebar clipping.** On short landscape phone viewports
  (`840×390`), keep the lower half of the left sidebar—including **Start
  sharing**, the user avatar and settings—reachable without clipping.
- [ ] **Pinned room windows on the Windows desktop.** Check names, avatars
  and microphone indicators over light and dark applications at minimum and
  maximum backing opacity. Verify that a click reaches the intended application,
  then unlock and interact with the same window again.
- [ ] **Images in chat.** Reuse the prepared thumbnail while sending without
  replaying the message animation or losing cancellation. When the viewer or
  sender already has the verified original cached locally, open it directly
  across reloads instead of resetting to the static thumbnail, and evaluate safe
  animated inline playback for small GIFs within history limits. Review grouped
  pictures, navigation between originals and consent before loading link previews.
- [ ] **Launcher and home flow simplification (#609).** Streamline the path
  between the launcher, startup configuration, channel overview and rooms so
  returning home and changing hosting settings feel cohesive. Split the launcher
  sidebar by semantic layer—**Saved** channels (user-pinned favorites),
  **Recent** visits (lightweight with one-click pinning) and **Approved** sites
  (moved to permission management unless saved)—and reuse locally obtained
  channel icons on visited launcher bookmark rows without fetching favicons
  for unvisited bookmarks. When starting with an existing public address,
  show the local check result as Piik Tunnel does. If this device cannot
  verify the address, let the channel start and explain that friends outside
  the network may still reach it. Test with NAT loopback disabled and keep
  rejecting addresses that lead to a different Piik channel.
  [#609](https://github.com/TNTcraftHIM/Piik/issues/609)
- [ ] **Message drafts, lightbox and alignment polish.** Show image thumbnails
  in message drafts, scale small thumbnails proportionally in the image
  lightbox, align the feedback dialog footer GitHub link with its content line,
  and normalize invitation-card description line height and mixed status font
  sizes.
- [ ] **Wide-screen sharing settings.** Evaluate a settings drawer beside
  the source preview. Verify that resizing preserves the selected source
  and settings, controls stay reachable and closing returns keyboard focus.
- [ ] **Public notices and private feedback.** Evaluate a hosted room where
  only designated moderators publish announcements. A visitor and those
  moderators can read and reply to the visitor's feedback. State the audience
  before sending. Enforce it in live delivery, history, quotes, attachments,
  reactions and notifications. Keep visitor media publishing off. Check
  moderation access, revocation and retention before a public trial.
- [ ] **Member actions.** Specify when an avatar opens a profile, a larger picture, or
  interactions in chat, lists and on the couch. Separate self edits and common
  actions from room and channel moderation. Before offering removal, identify
  the affected person and scope and distinguish it from hiding an offline row.
- [ ] **App navigation on devices.** Test **Return to launcher** during a
  stalled connection and after entering the wrong channel. Check expired
  temporary links separately from saved channels. Distinguish
  closing the window, staying in the tray, returning to the launcher and
  quitting the App.
  Test with an active voice call and a room hosted by the App. Include an
  already open channel-details window and Windows text scaling.
- [ ] **Room codes across devices.** Verify direct copying and same-channel
  entry for public rooms and private rooms with and without a password.
  Check offline rooms, reconnects, invitation resets and password changes.
  Verify that a password-free link leaves the code's password check intact
  and that full links work with ambiguous codes and older clients.
- [ ] **Room navigation on devices.** Check sidebar discovery, tab changes,
  keyboard focus and Back with screen readers and physical touch controls.
  Include the unread indicator and returning from the room window.
- [ ] **Demo lifetime.** Decide when a guest-created room should expire after
  its host leaves. Keep transient reconnects distinct from leaving, and check
  what guest profiles are visible outside shared rooms. Track the size of
  profiles, avatars, room metadata and server-hosted media separately. Keep
  historical attribution and live grants intact when reclaiming unused data.
- [ ] **Shared interface refinement.** Verify platform text selection and Copy,
  and screen-reader feedback, through the touch message and share controls on
  physical phones.

## Held By Owner

- [ ] **Automatic App installation of updates.** Keep the current update
  check and download links. Revisit automatic replacement only after trusted
  code signing is available.
- [ ] **App takeover of uploaded files.** Closing the uploader page ends
  its offer. A linked App can relay a live transfer. It does not take over
  the original after the page closes. [File sources](./research/channel-storage-and-identity.md#file-sources-and-reachability)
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

## Parked Product Work

- **4.x protocol review.** Revisit [room names, backups, room codes and source lifetimes](./research/v3-protocol-lessons.md)
  with mixed-version clients and existing room data.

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
