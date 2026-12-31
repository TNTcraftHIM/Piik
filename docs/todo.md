# Current TODO Ledger

This ledger holds unfinished work and the owner's holds.

Prioritize reproducible failures in startup, room access, conversation, media,
recovery and shutdown.

## Now

### 3.0 maintenance

- [ ] **Self-hosted tunnel addresses.** Verify that a host can choose an
  independent tunnel server and reuse the channel's HTTPS address. Test entry,
  chat and reconnection with Quick Tunnel unreachable on both sides. Check separation
  between channels, credential rejection, permanent retirement, App restarts
  and tunnel server restarts. Keep existing addresses and Quick Tunnel available.
- [ ] **Room communication under load.** Monitor creation, invitations and
  voice during sharing. Include simultaneous private-room joins and changes
  to access during a share. Separate server queue age, the lightweight host's
  response and actual playback. Extend the [repeated room update checks](./verification-status.md#current-evidence)
  to live media and slow receivers. Measure retained memory and encoding
  cost with mixed clients, images and large rooms. Measure end-to-end
  profile saves with concurrent readers and avatar changes as the number
  of offline rooms visible to the editor grows.
- [ ] **Restart under load.** Extend the [one-CPU call recovery checks](./verification-status.md#current-evidence)
  to separate networks and slow receivers. Check the spread of automatic
  retries across clients and immediate manual retry under packet loss.
- [ ] **Concurrent media setup.** Check WebKit on a device with WebRTC.
  [Current coverage](./verification-status.md#current-evidence)
- [ ] **Mobile entry and viewing.** On an affected iPad, separate HTML delivery,
  script startup, browser support and channel admission. Check the first
  picture and message history independently on iOS browsers after reconnecting.
  On iPad, stall the room runtime during admission. Verify that the room
  opens, retry the download and check that chat becomes available without
  sending a second Join. Repeat with a one-time App launch.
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
- [ ] **AtomGit share previews.** Find the source of the outdated 20-viewer
  limit in [repository](https://atomgit.com/TNTcraftHIM/Piik) metadata.
  Compare the HTML description, Open Graph and Twitter descriptions with
  the visible introduction and the [website FAQ](https://piik.tv/?lang=zh-CN#faq).
- [ ] **Recovery reports.** On physical Android and Windows devices, verify
  recent history and address redaction after normal shutdown and a crash.
  Check an App replacement on the same port before the old socket reports
  closure or between popup handoff and archive submission. Verify that the
  replacement receives no report, page-only export and checkpoints remain available, and
  cancelling a pending export does not start a second download.
- [ ] **Room interface.** Verify the first join, member card and active media
  with long names and roles on narrow screens and at desktop text scales.
  Check the divider with the side panel open and the full App authorization
  prompt visible.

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
  Repaint twice within one capture interval, then hold the window still. Verify
  that the last image reaches every encoder without copying every skipped frame.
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
  Compare simultaneous viewing of one share via a linked App and a direct
  browser under the same loss pattern. Match Native ingress, layer selection
  and outgoing frames to each viewer's decode and presentation intervals.
  Distinguish unavailable measurement from zero and transport from presentation.
  Field-test the retained voice element play rejection and subsequent
  retry/playing outcomes; received audio does not establish audible output.
  Network-path history does not identify an OS network switch: the existing
  interface watcher ends with initial ICE gathering, and Wi-Fi-to-hotspot can
  remain Wi-Fi. Keep that evidence boundary explicit rather than infer access type.
- [ ] **Android screen sharing after a settings change.** On the affected phone,
  compare default settings with a saved resolution or frame rate, changing one
  value at a time. Check what size, frame rate and bitrate reach MediaCodec
  when H.264 is unavailable and VP8 configuration fails. Verify that returning
  to a supported setting restores sharing and remote playback without clearing
  App data. [Emulator coverage](./verification-status.md#windows-and-android)
- [ ] **Android AVC profile compatibility.** On the two beta.135 handsets that
  sent High-profile keyframes, verify the requested Constrained Baseline
  profile in the first SPS and playback on an independent receiver.
- [ ] **3.0 field feedback.** Collect reports with the exact Windows App,
  Linux Server and Android versions. Prioritize first
  invitation, actual picture and voice, continued use and attachment access.
  Reproduce reported failures at their owner; the [existing checks](./verification-status.md)
  do not need repeating unless affected code or conditions change.
- [ ] **Automatic encoding under load.** Exercise H264/VP8, provider failure,
  queue pressure and adaptation on Windows, Android, Linux and macOS.
  Allow for estimator warm-up and worker replacement. Check MediaCodec
  resizing and per-output encoding lifetime and limitation durations on macOS.
  Compare large H264 delivery and presentation gaps with real OBS cadence,
  other adapters and independent networks at the same receiver buffering.
  For quiet external video and rate changes, separate ingress, demand and
  allocation. Resume a silent layer after the measured layer stops. Match
  concurrent keyframe requests to output and playback gaps after uplink loss.
  Verify SDK probing at unchanged estimates after a limit change, a second
  burst and removal and return of the last probe-capable sender. Compare
  feedback age, layer rates and probe clusters across the forwarding server.
  [Load controls](./research/webrtc-encoder-pool.md#rust-worker-cadence-control) ·
  [Receive boundary](./research/webrtc-encoder-pool.md#large-h264-reassembly) ·
  [Delivery evidence](./verification-status.md#current-evidence)
- [ ] **OBS WHIP frame stalls.** Isolate the reproduced 4K
  playback stalls. With the same encoded pictures and timestamps, vary only
  submission timing after large pictures. Correlate final sends, decoding and
  presentation by RTP timestamp. Preserve reference chains, rate recovery and
  interactive latency. Receiver queue sizes do not define a sender limit.
  Distinguish startup and switching back to original video from sustained
  playback. Recheck the reported 1080p60 case separately.
  [Queue policy](./research/webrtc-encoder-pool.md) ·
  [Playback evidence](./verification-status.md#current-evidence)
- [ ] **Automatic codec selection.** Verify [Auto](./standards/media-quality.md#codec-decision)
  on current pages stays on H.264 or VP8 through startup, live changes and
  late joins with new and older Apps. On constrained networks, check AV1 and HEVC
  trials from older senders or legacy requests separately. Require per-viewer
  decoding and presentation evidence. Compare handoff gaps, detail and audio continuity
  with compatible-only playback as bandwidth falls. Distinguish withdrawal,
  allocation exhaustion, priming, decoder failure and post-promotion recovery.
  Reproduce the [multi-page decode stall](./verification-status.md#current-evidence)
  on separate machines. Compare complete frames, jitter buffer releases and
  completed decodes on the same input before and after other viewers join.
  For a [quiet three-hop relay](./research/realtime-quality-adaptation.md#startup-quality-restriction),
  measure time to the last viewer's first picture on separate devices. Check
  whether a probe received no new input or received frames without encoding.
  For the [pause on returning to Auto](./research/browser-local-encoding-pool.md#returning-to-auto-after-av1-rejection),
  trace the first H264 keyframe from encoding to presentation for the
  viewer already watching AV1. Check the previously blocked viewer separately.
  If Android HD startup returns to waiting after the first picture, align
  offer, presentation, track removal and frame times on the same viewer.
  Test trials from older Browser publishers and Apps serving legacy requests
  through the viewer's App to its linked page.
  Check suspension and recovery of redundant upstream video across platforms.
  Defer extending the legacy trial carrier beyond the sole linked page
  until after release. On that path, verify external AV1 sequence expansion
  on an independent frame within the negotiated limit, preserving the prior
  feed declaration.
  [Android evidence](./verification-status.md#windows-and-android) ·
  [Codec design](./research/webrtc-encoder-pool.md#codec-interoperability-boundary)
- [ ] **Manual codec and encoding method.** Exercise the [codec contract](./standards/media-quality.md#codec-decision)
  on macOS, more Windows adapters, physical Android and receiving browsers.
  Check first frames, relay fidelity and continued audio and other video for
  incompatible viewers. Separate timeouts from confirmed decode failure.
  Test strict hardware and software, same-codec fallback with the encoding
  method set to Auto, failed live edits, method reset and Browser capture.
  Include AV1, HEVC and mixed Web, App and room versions that may omit the
  lock. Compare decoding cost and sustained presentation under matched input.
- [ ] **Native preparation resource policy.** Establish the Pool socket allowance
  from measured process resources and validate the DNS, classification and
  active-check windows, including late-starting wider-survey sockets.
  Extend the Linux resource controls to other supported runtimes and independent
  networks. Keep new mappings, traffic on existing mappings, authenticated
  completion and delivered media separate.
  Measure retained sockets and readers after consecutive preparation grants
  on a relayed connection. Confirm which candidates the RTC still needs
  before retiring any previous source.
  [Preparation controls](./research/nat-traversal.md#random-mapping-collision-control)
- [ ] **NAT connectivity.** Test preparation regrant on retained pairs after
  signaling recovery and a network change. Preserve working RTC and demand.
  Exercise direct retries and repeated trials while Server forwarding stays
  live until the receiver confirms handoff. Include shared-pair retirement.
  Compare freshly observed retained-socket mappings, selected paths, decoded
  media and time to first picture across independent networks.
  Check STUN reply admission, late survey sockets and early known endpoints
  during multi-address Pool/Search, including pool allocation failure.
  Keep prediction-age work with preparation policy. Test relay discovery and
  early preparation under concurrent demand. Verify original RTC candidate
  retirement and trace streamless Browser attempts through standby and App
  preparation. Identify proxies and tunnels in regional comparisons.
  Investigate same-egress Android receiving only STUN replies and Linux
  Browser ICE failures alongside working IPv6 viewers. Match both endpoints
  in the same failure window. For the beta.136 campus PC and cellular App,
  correlate phone linkage, route, signaling and applied answer with Native
  preparation and ICE. Separate prepared IPv4 from IPv6 recovery for
  Named/Irregular and Irregular/Irregular pairs. With signaling alive,
  change physical networks on Android and desktop. Retire removed addresses
  while valid delayed work continues under the existing retry owner.

### Reports awaiting field reproduction or retest

- [ ] **Demo starts at low resolution.** Compare the first blurry share with a
  second share using the same source and viewer. Match capture size, encoder
  output, received layer and rendered size. Compare the first handoff to
  `balanced` with the [single-layer startup tests](./research/realtime-quality-adaptation.md#startup-quality-restriction).
  Separate any later resolution change and time its recovery on the same stream.
- [ ] **Cursor trails on a shared display.** Track the moving cursor at matched
  frame rates from capture through preview to reception. Identify the receiver
  decoder and where trails start. The Windows Browser sender reported frequent
  H.264 keyframe requests.
- [ ] **Subscribed without a picture.** A 3.0.0 Windows pair applied remote
  candidates and failed to establish media three times. Match eligible channel
  paths to both endpoints before changing timing. A similar report from another
  channel lacks sender evidence.
- [ ] **Room writer replacement during sharing.** Viewer reports show the same room
  recovering with a new writer binding after picture loss on Windows. Test the
  Windows key and capture stop separately. Match host connection and room lifecycle
  to publication retirement. Check room selection and sharing continuity
  independently.
- [ ] **Required-server H264 freezes.** Reproduce periodic beta.129 hosted 1080p60
  H264 freezes through required Server forwarding. Align ingress, forwarding waits,
  keyframe requests and presentation on one layer. Locate the SRTCP warning
  relative to freeze onset and recovery. Aggregate timing leaves causality open.
- [ ] **Android local room commands time out.** On the beta.129 handset, trace
  hosting mode and send, receipt and reply for both timed-out `create_room` calls
  across Native registration and Domain handling. Channel and App readiness were
  recorded later. Compare restart with data retained to reported recovery after
  clearing App data. Trace beta.120 browse and voice timeouts on the channel
  WebSocket independently of same-device RTC failure. The reporter tried Edge and
  the device browser. Obtain App tunnel evidence for the separate public-address
  wait.
- [ ] **Android App approval and report delivery.** Retest beta.120 approval after
  cancellation with saved state. Locate the HTTP export failure in the fallback
  report and Native save-task logs. For beta.129, full export waited until
  page-only fallback. Trace popup opening and report handoff on a newer build
  separately from room creation. The separate Windows report showed public-name and
  Browser STUN lookup failures with working local Native capture.
- [ ] **Native remote control interruption.** Retest beta.120 on the corrected
  transport. Input binding disappeared before consent ended. Identify the
  initiating endpoint from release reason and controller transport. Verify that
  transient send-buffer growth preserves usable input and source-only disconnection
  retires the old input path. Check the [route change window](./standards/remote-control.md#release-and-failure)
  before and at expiry, including repeated retries, stale input, pause, stop,
  source replacement and revocation while waiting.
- [ ] **Android self-preview loses its video track.** On Xiaomi 17 Ultra (Android
  17, beta.108), the fault recurs across browsers despite successful local
  ICE/DTLS. Both flows fail immediately after a second remote offer and lose one of
  their two tracks. Neither admits a video access unit. Check Native output
  retirement, negotiated format and encoder output in capture diagnostics before
  changing policy. Zero sent frames leaves encoder output unknown.
- [ ] **Linux VA encoding colour corruption (#580).** On Intel Arc compare
  low-resolution system-memory NV12 upload with packed RGB converted to VA memory.
  Check geometry and format negotiation in the current pipeline. Conversion after
  NV12 upload may preserve corruption.
- [ ] **Desktop sharing recaptures room voice.** Retest 3.0 full-desktop Piik
  exclusion on the affected setup after the WebView audio-process fix. The
  generated App control verified only the selected audio root. Track the earlier
  unversioned report separately.
- [ ] **Proxy-dependent connections drop.** Timestamp a 3.0 failure with system
  proxy and no TUN. Align room activity, proxy process, TCP errors and host/network
  resources. Native UDP preparation uses direct sockets. Verify the trigger before
  attributing it to Clash UDP association or changing proxy settings.
- [ ] **Chat works but video never starts after closing a proxy
  ([#626](https://github.com/TNTcraftHIM/Piik/issues/626)).** Reproduce the
  Windows 3.2.1 report with the proxy active at first watch, then close it.
  Compare both peers' signaling, selected media path and first frame with
  a clean start. Check whether the active interface or default route changed.
- [ ] **Green edge in local preview.** The beta.120 windowed-game screenshot still
  shows the edge. The beta.108 report used 1920×1082 AV1 on WebView2 158.0.4370.45
  D3D11, adapter unknown. The affected Chromium tag enables shared textures.
  Chromium documented matching top-row corruption on AMD.
  [Upstream defect](https://chromium.googlesource.com/chromium/src/media/+/8562ac87ae870337c5abf45d85d3383ccd9cd5a7)
  Generated NVIDIA and AMD controls have yet to reproduce it. Compare intrinsic and
  composed rows of one frame, then isolate `D3D11VideoDecoderUseSharedHandle` on
  the affected hardware with decoder and sample fixed.
- [ ] **Windows process exit.** Retest child-output reads with physical capture. On
  AMD trace window listing, thumbnails, selection and capture start separately. If
  Piik exits again, restart and export the prior session to locate its last
  failure. Identify the resource lost in the separate overnight sharing failure.
- [ ] **iOS synchronized playback.** Check ManagedMediaSource admission on iPhone
  11 and periodic stalls on iPhone 17 Pro Max. Log format, playback mode, reads and
  seeks. Compare element-volume limits with audible output.
- [ ] **App entry and invitation feedback.** Verify first approval without reload
  and stable App feedback on the reported public site.
  On beta.125, Open and bookmarks stall on a phone while a laptop opens the same
  invitation over Wi-Fi. Trace launcher, App, remote probe, Android verification
  handoff, local commands and full export during the wait. Test for blocking by
  synchronous certificate verification.
  [Android verifier issue](https://github.com/rustls/rustls-platform-verifier/issues/264)
  For beta.120’s minutes-long Open before a temporary-address error, align saved
  Open and Browser timing with an ordinary browser on that device. The five-second
  probe timeout covers only part of Open. Verify expiry independently.
  Retest direct self-signed HTTPS IP invitations and Native connection after host
  and App restarts. Test [external addresses with frp](./guide/frp.md) and reverse
  proxies across networks without NAT loopback or with custom health routing.
  Trace the Cloudflare startup exit using current diagnostics on the affected
  network. For 1033 after sharing starts, align last connector registration and
  exit with capture and room state. Test four initial Quick Tunnel attempts with
  and without provider delay. After the fourth HTTP 429, check extended waiting,
  cancellation, restart and reset on success.
  Compare a stable static client plus temporary signaling with
  [forwarding the entire page](./research/cross-platform-client-runtime.md#localhostrun-probe)
  across independent networks. Measure first load, admission, refresh, late joins
  and recovery after expiry, including reconnection without a direct path. Verify
  self-hosted channels remain independent.
  Both 2.x and 3.0 saw first-allocation failures. Comparing rates requires complete
  attempts including successes and cancellations. Separate initial refusal, refusal
  after child restart, edge registration and manual address checks. Acquisition was
  serial, with provider quota and cooldown undocumented. Check retry state and
  cancellation in the invitation panel.
- [ ] **Windows interaction stalls.** During More options, playback-popover closure
  and maximize/restore on the affected machine, measure Native host queue delay,
  renderer timing and physical presentation separately.
- [ ] **Missing chat thumbnails.** Trace old and new messages through stored
  history, media clearing and rendering to isolate which thumbnails disappear.
- [ ] **Webpage startup and seek delays.** Identify delivery path and measure time
  to first read, connection and picture on the affected source. Trace stalls and
  clock realignment after Sync watching seeks. On constrained links match joins and
  departures to sharer buffering, shared clock, upstream changes and segment
  delivery to existing viewers. Test a viewer joining after a pure relay
  has dispatched a full window. Compare adjacent and shared ranges, a fast
  first read followed by slow reads, and a single distant viewer with an
  idle peer. For each reader, separate origin response time, queued frames
  and complete range delivery. Check the first block, next missing block
  and total time for HLS and file playback. With a constrained origin, compare
  independent HLS requests with the App's reuse of eligible segments. Match
  pauses to the host's buffered time. Verify Windows WebView cookie
  lookup latency and cancellation on a device. Define when the delivery owner considers route
  search complete before adding a terminal Watch state. Missing upstream can mean
  pending work or temporary capacity pressure.
- [ ] **Webpage source selection on the reporting setup.** Verify viewing state
  after selecting another video, changing its media source and confirming or
  cancelling private preview. If a join closes the original page on Windows, align
  stop reason, activity, selected page and first App control close. Reuse popup,
  consecutive replacement and same-page selection
  [controls](./verification-status.md#current-evidence).
- [ ] **Webpage viewer readiness.** Reproduce loading viewers marked as watching in
  both player and participant list, including Native original-page playback.
- [ ] **Intermittent App-to-Browser virtual LAN video.** After playback starts,
  match replacements roughly every 22 seconds to received frame counts and first
  flow retirement. Host capture and encoding continue. Separately identify
  endpoints and first retirement for beta.110’s repeated picture recovery and
  roughly one-second voice delay. That package predates Auto admission and
  idle-pool growth.
- [ ] **Two-App connection failure.** Align source/viewer endpoints, App control,
  Native generations, STUN and ordinary/enhanced ICE for the failed attempt. On the
  beta.120 phone with App control and no Native endpoint, check retirement,
  automatic return on readiness and helper association after rejected binding.
  Trace Windows Native peers with no replies separately. Where one Windows socket
  saw multiple mapped IPv4 addresses, retest preparation on each target’s original
  socket through ordinary ICE nomination and save the failed checklist.
  [Field survey](./research/nat-traversal.md#field-survey-and-search-order)
- [ ] **Browser window selection stalls.** Manually select another Chrome window
  with window audio on the affected machine.
- [ ] **App source selection fails or disconnects.** Time the failed request and
  record its outcome. Match webpage selection disconnects to the first control
  close above, picker timeout and enumeration failure. On the matching Android
  package test rejected admission, cancellation with the system picker open and a
  late cancelled intent during a new request.
- [ ] **Member-video viewing on the reporting network.** Retest the authorized
  source in updated App and Browser. Record player and sharing mode, then isolate
  source access and delivery failures.
  [Member-video controls](./verification-status.md#current-evidence)
- [ ] **No media with a weak site and strong source.** Record source limit,
  selected path and first media received by the affected peers across independent
  networks. Check whether an earlier pending viewer occupies a source slot using
  the
  [three-browser control](./research/network-lab.md#screen-capacity-with-an-unreachable-first-viewer).
- [ ] **Shared-screen blur, stalls and Native performance.** Trace capture,
  conversion, encoding, applied quality, route and receiver arrival, decoding and
  presentation during the fault. For low upload compare pair estimate, audio and
  actual video grant on the same output and interval under normal load and
  contention. Verify remote output separately from preview.
  Compare [sustained H264 recovery](./research/browser-local-encoding-pool.md#sustained-h264-recovery)
  using the same moving scene and starting size. Record frame gaps when
  changing picture preference.
  [H.264 controls](./research/network-lab.md#hosted-h264-with-two-viewers)
- [ ] **Windows 4K60 GPU usage over time.** Repeat the
  [eleven-minute controls](./research/webrtc-encoder-pool.md#windows-4k-h264-over-time)
  for [#614](https://github.com/TNTcraftHIM/Piik/issues/614) with full capture,
  preview and a viewer on the reported RTX 5080 setup. Separate per-process GPU
  engine time, memory and worker lifetime from gaps near browser keyframes.
- [ ] **Windows profile image selection.** Compare launcher profile, channel
  profile and chat attachment pickers with the same channel in a browser. Record
  App/WebView2 versions, dialog appearance and retry after cancellation. Match
  requests to browser outcomes without file names or paths.
- [ ] **Windows H.264 format changes.** Verify hardware output renegotiation on the
  Intel setup in [#452](https://github.com/TNTcraftHIM/Piik/issues/452).
  Distinguish injected and driver-generated notifications.
- [ ] **Windows shared sound only works with process exclusion.** On beta.29
  excluding any process restores sound. The same setup on beta.25 worked normally.
  Compare default-endpoint packets and queue/output progress with process loopback.
  For [#534](https://github.com/TNTcraftHIM/Piik/issues/534), trace the
  application’s playback endpoint and capture before and after first exclusion. The
  [output-routing control](./research/media-fidelity.md#windows-output-routing)
  reproduced this on an alternate endpoint. Trace each setup independently.
- [ ] **Host UDP errors and blurry viewing.** Match repeated Windows error 10051
  (network unreachable) to the selected path or other ICE candidates. Correlate the
  viewer’s resolution with network and encoder budgets. The removed-address fix
  lacks a matching control.
- [ ] **Mobile reconnect report.** Find the Browser RTC setup error or socket close
  behind site reconnects while waiting for a share. On return from background to a
  running share, verify one automatic resume of the original screen with no stale
  waiting card or manual rejoin.
- [ ] **3.0 viewing remains at 60 fps above the requested setting.** Record the
  actual source, applied resolution and frame rate, receiver counters and displayed
  statistic. Compare capture, encoding, reception and decoding cadence.
  [encoder assessment](./research/webrtc-encoder-pool.md#rust-worker-cadence-control).
- [ ] **Voice crackling under game load (#597).** Start with two Browsers and
  enhanced suppression. Listen at the receiver before and during gaming on the
  affected laptop. Repeat with the sender in App WebView. Test both runtimes again
  with default processing. Match audible gaps to processing time, loss and playback
  stalls.
- [ ] **3.0 Windows shared-sound noise.** Crackling appeared in 3.0 on a setup
  quiet in 2.x. Excluding the Piik window clears it. Excluding a silent unrelated
  window leaves it audible. Confirm process identity, retest the separate
  [PCM continuity correction](./research/media-fidelity.md#30-pcm-continuity) and
  verify intended audio survives exclusion.
- [ ] **Blue-tinted sharing (#529).** Collect missing source, codec, GPU and
  HDR/SDR details. Existing SDR tests leave the cause open. Compare sender and
  receiver colour bars or solid colours before changing bitrate, colour metadata or
  filters.
- [ ] **3.0 iOS/iPadOS room voice feedback.** With processing disabled, a PC
  listener hears mono. The beta.120 report describes left-only sound. Measure
  actual PCM channel count and per-channel levels at capture, publication and PC
  decode in the same attempt with processing off and on. Web Audio configuration
  alone leaves input width unknown.
  [Controlled stereo input](./research/media-fidelity.md#30-room-microphone)
- [ ] **Linux capture ends after selection (#499).** On niri/Wayland with GStreamer
  NVENC, [#499](https://github.com/TNTcraftHIM/Piik/issues/499) shows capture
  ending before Browser connection cleanup. Collect the Native failure to isolate
  encoder and Portal causes.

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
  before and after writer registration, with both hosting modes. Check large
  creator inventories that fit the archive but exceed the Welcome frame
  budget. Keep unrelated sessions available and surface the error to the
  operator. Preserve offline access, deletion retries, hosted room recovery
  and older clients.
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
- [ ] **Android shutdown and export.** Stop Piik from the notification with
  the WebView in the foreground. Verify the window, voice and capture lifetimes
  against Back and a service restart. On a slow page, retry a diagnostic or
  room export after the save dialog becomes available. Verify the resulting
  file and cancellation on a physical device.
- [ ] **Android landscape margins and media fullscreen.** On physical Android
  devices with display cutouts, verify system-bar and cutout safe areas in
  ordinary rooms, light/dark wall-color alignment across system and page themes,
  short-window edge-to-edge layout (`channel-living.css`), cutout-spanning
  media fullscreen, rotation and split-screen resizing, and Back dismissal
  (`WebViewActivity.java`, `AppWebView.java`). Check that sharing, voice,
  profile and settings controls remain reachable in landscape with two voice
  rooms and long names, including after opening the room list.

### Upstream and publication

- [ ] **Release mirror platform integration.** Verify a supported way to create
  the platform's Release tag or trigger its immediate synchronization during
  publication. [Mirror operations](./operations/github.md#atomgit-download-mirror) owns setup.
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
  Check that a replacement ICE pair on a withdrawn base needs a fresh
  response before nomination. After a primary SSRC change, verify that
  late RTX packets cannot consume the new stream's sequence numbers and
  that a sender can reuse its retransmission SSRC.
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

## Next

### Planned implementation and acceptance

- [ ] **Architecture review after 3.3 stabilizes.** Follow each user workflow
  through startup, changes, recovery and retirement. Identify repeated decisions,
  unused paths and duplicated state. Verify each simplification against the
  behavior it owns, including permissions, compatibility and resource cleanup.
- [ ] **Static simulcast layers.** On hardware, compare both arrival orders
  near the one-second boundary. Match keyframe requests to delivered frames,
  bytes and actual layer switches. Verify fallback and recovery during a
  real interruption before changing the threshold.
- [ ] **Frontend responsibilities.** Split large components by responsibility,
  starting with source selection, live share controls and webpage playback.
  Keep one owner for each pending action. Check cancellation, source changes
  and closing a panel while an action is in flight.
- [ ] **Room presentation ownership.** Reuse member actions across the
  room, conversation and detached window while preserving each document's
  popover anchors, focus and avatar preview. Consolidate the remaining
  room-name fallbacks during recovery. Keep confirmed grants and denials
  separate from temporarily retained display names.
- [ ] **Windows browser handoff lifecycle.** Consolidate quit and handoff
  state between `app.rs` and `app_windows.rs`. Verify responsiveness while
  saving a remembered choice. With a real tray and console, cancel the system
  confirmation after the WebView prompt fails and check that the main window,
  child windows and active shares remain intact.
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

- [ ] **Gamepad buttons on touch screens.** Let the virtual joystick send
  button presses alongside its axes through the existing gamepad report.
  Check simultaneous presses, cancelled touches and release on loss of control.
- [ ] **Remote control discovery, data-channel status and approval alerts.**
  Verify first-time consent on macOS and Windows and the Linux portal flow.
  Check pending requests while switching rooms or sources, including withdrawal
  before an OS dialog returns. Verify the Windows notification on a real desktop,
  including a muted system and a click after the request ends. Check discoverability
  with older Apps and during data-channel setup. Evaluate background notifications
  on the remaining desktop platforms.
- [ ] **Pinned room windows on the Windows desktop.** Check names, avatars
  and microphone indicators over light and dark applications at minimum and
  maximum backing opacity. Verify that a click reaches the intended application,
  then unlock and interact with the same window again.
- [ ] **Images in chat.** Verify prepared thumbnails and cancellation on send
  and retry, without replaying message animations. Reuse verified cached
  originals across reloads. Check grouped navigation and focus with touch
  and keyboard. Evaluate small animated GIFs within history limits and
  require a consent review before loading link previews.
- [ ] **Launcher and home flow simplification (#609).** Streamline the path
  between the launcher, startup configuration, channel overview and rooms so
  returning home and changing hosting settings feel cohesive. Reuse locally obtained
  channel icons on visited launcher bookmark rows without fetching favicons
  for unvisited bookmarks. With NAT loopback disabled, verify that the
  channel starts when this device cannot verify its own public address,
  that the launcher explains the local result and allows a retry, and
  that friends on another network can reach the intended channel. Check
  separately that detecting another Piik channel during startup still
  blocks the launch.
  [#609](https://github.com/TNTcraftHIM/Piik/issues/609)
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
- **Windows code signing.** Complete provider review, confirm the production
  certificate and verify signed packages before enabling release signing.
  [Test procedure](./operations/github.md#windows-test-signing) · [Public policy](./guide/code-signing-policy.md)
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
