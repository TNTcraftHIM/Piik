# Current TODO Ledger

This ledger holds unfinished work and the owner's holds.

The 3.0 internal candidate packages the Windows App, the Linux Server and the
Android APK. macOS packaging is outside this candidate. During the feedback period, confirmed
blocking defects in startup, room access, conversation, media, recovery and
shutdown come first; UI polish, terminal presentation and alternative views do
not delay that delivery. Defects that also apply to published 2.x go to its
maintenance line.

## Now

### Active work

- [ ] **Several shares from one participant.** Implement independent share
  instances through the page stage and controls under the
  [activity model](./research/channel-network-design.md#activity-and-lifecycle).
  Verify simultaneous physical App captures and independent original-page
  windows. An add or failed switch preserves unrelated shares.

- [ ] **Shared workspace frame.** Use the same header and sidebar geometry in
  Full and Minimal. Keep room-panel buttons beside their panels, stable on
  open and close, and separate from global App and window controls.
- [ ] **Participant failure feedback.** Preserve failures of distinct watched
  sources in the sofa and member summaries without counting a second endpoint
  of the same working source as another failed activity.
- [ ] **Sound and floating-window controls.** Put playback and feedback settings
  beside voice controls, available without joining voice. Present the room
  window and speaking overlay as views of one window.
- [ ] **Public address management entry.** Reach the existing local App address
  controls from the invitation panel; keep bookmarks focused on saved sites,
  permissions and launch preferences. Verify local-host authority and refreshed
  room links and QR codes.

- [ ] **Mechanism-level necessity audit.** Compare each mechanism with the
  simplest form that serves its product role. Review connection-pool leases,
  path planning, discovery, admission and password verification, forwarding, encoding, watch and file
  delivery, room storage and session lifetimes. Validate a replacement before
  reshaping its owner; remove superseded state and work in the same change.
- [ ] **Windows process exit.** Retest the corrected child-output reads with
  physical capture on the reporting setup. Verify the interrupted-session
  record and manual export. The overnight sharing failure is a separate
  report: identify which live resource stopped.
- [ ] **Native-window App connection.** Verify first approval from a public HTTPS
  site against actual health and control requests to the selected local App.
  Keep the installed shell, site approval and ready Native link distinct from
  the browser's informational permission query.
- [ ] **iOS synchronized playback.** Verify ManagedMediaSource admission on the
  reported iPhone 11 and periodic stalls on iPhone 17 Pro Max. Record actual
  format, playback mode, reads and seek events. Check element-volume
  restrictions against audible output.
- [ ] **App path-preparation field acceptance.** On independent networks, verify
  preparation feedback through App-assisted viewing and Native voice relay paths.
  Correlate the displayed result with the selected path and actual playback.
- [ ] **Native preparation resource policy.** Derive socket allowance from the
  process's actual resources and validate aggregate probe pacing. Establish the
  active-phase deadline separately from queue wait; the current two-permit
  policies and five-second active deadline still need their basis. Verify three
  simultaneous App viewers in both irregular-NAT directions.
- [ ] **Current candidate priority: NAT connectivity.** Verify relay discovery
  and early relay preparation on independent networks and during concurrent
  activity demand. Field-test initial ICE retirement with finite candidate work,
  including results queued for the original RTC. Identify proxies and
  tunnels in regional reachability measurements. Trace the reported sequential streamless Browser attempts
  against standby admission, activity demand and the App's own preparation.
  Find why a same-egress Android run received STUN replies and no peer
  datagrams.
- [ ] **Browser/App acceptance scripts.** Run the corrected long scenarios
  with matching newly built executables and record their outcomes.
- [ ] **Whole-site recovery.** Define the authority and activity lifetimes when
  the channel and all online peer witnesses are lost together. Individual
  endpoint recovery and a full site restart have different admission outcomes.
- [ ] **App entry and invitation feedback.** Verify first approval without a
  page reload and stable App feedback on the reporting public site.
  Retest the reported Cloudflare startup exit using the new diagnostic stage
  on the affected network. Mobile entry responsiveness follows desktop work.
- [ ] **Windows interaction stalls.** On the reporting setup, compare host
  queue delay and renderer frames during More options, playback-popover closure
  and maximize/restore. Verify the opt-in timing report during a real delayed
  event and normal shutdown.
- [ ] **Native caption visual acceptance.** Verify the integrated caption's
  materials against the underlying page in both themes on the matching Windows
  package, including modal surfaces and maximize/restore.
  Verify shared typography, launcher sidebar collapse and the setup action
  through the actual Native windows.
  Restore touch dragging with host-owned gestures. CSS drag regions are
  disabled.
- [ ] **Missing chat thumbnails.** On the reporting setup, trace the message
  through stored history, media clearing and rendering. Check whether the
  failure affects older history, new messages or both.
- [ ] **Webpage startup and seek delays.** On the reporting source, identify the
  delivery path and measure time to the first read, connection and picture.
  Trace stalls and position realignment after seeking through Sync watching.
  Define the delivery owner's outcome for a completed route search before adding
  a terminal Watch state; a missing upstream alone also covers pending attempts
  and capacity that can become available.
- [ ] **Complete-playlist memory ownership.** Account for raw input, parsed
  entries, rewritten output and overlapping snapshots across the App and byte
  receiver. Resolve allocation failure at the reader owner without restoring an
  unsupported document-size cutoff. Check source retirement and cancellation.
- [ ] **Browser session ownership.** Continue accepted
  [ADR-0015](./adr/0015-browser-session-lifetime-owners.md) with remaining
  history ownership, operation feedback, capture, embed
  and source-setting operations. Review acquisition and release at the actual
  resource owner.
- [ ] **File transfer window.** Compare contiguous reads and concurrent ranges
  under the same byte budget, including completed bytes awaiting local writes.
  Verify direct and relayed downloads, cancellation and a slow destination.
- [ ] **Native optional-flow acceptance.** Record whether the receiver presents
  playback and produces audible sound on physical hardware. Reuse the
  [Driver and SDK controls](./research/network-lab.md#native-desired-capacity).
- [ ] **Apple UDP source selection.** Include the merged
  [Apple IPv4 source-selection fix](https://github.com/n0-computer/noq/pull/912)
  in macOS acceptance before changing the UDP dependency. Keep patch ownership
  in the [Native provenance](../prototype/channel-native/README.md#rtc-dependency).
- [ ] **Audio device acceptance.** Verify physical output selection across shared
  players. On unplug, check that the waiting player offers a device choice,
  retains the selection and recovers on replug. Check audible message alerts with the Windows
  App focused and in the background, including when it is visible but unfocused
  or behind another fullscreen window. Check alert suppression while its room's
  conversation popout is focused. Compare throw sounds in their intended window
  states.
- [ ] **Capture device loss.** On real hardware, validate what a Windows share
  does when its graphics device is lost (`capture/gpu.rs`, `capture/frames.rs`),
  then state the accepted behaviour in the
  [media standard](./standards/media-quality.md).
- [ ] **Webpage source selection and watching continuity.** Complete
  matching-package GUI checks for document navigation, popup selection,
  consecutive source replacements and a viewer reselecting its local video.
  Verify retained viewing, retired media grants and window-group closure through
  the actual Native windows. After an explicit stop, verify the waiting tile,
  viewer dismissal and a separately started share that requires a new Watch
  action. Keep member-site field acceptance separate.
  Verify changing the selected video or its media source through private
  preview, confirmation and cancellation on the reporting website.
  If the original webpage closes when a viewer joins, correlate its stop reason
  with the activity, selected page and first App control close on the reporting
  Windows setup. [Original-page controls](./verification-status.md#current-evidence)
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
- [ ] **Freeze the first public 3.0 contract.** Check the
  [rule for extending interfaces](./standards/versioning.md#extending-interfaces)
  against actual readers, writers and release storage fixtures. Complete
  Browser/App mixed-version artifact acceptance before publication alongside
  the SDK/Server controls.
  Review remaining frame budgets and request admission independently of the
  forwarding settings before the first public contract is frozen.
  Complete artifact controls for the unknown
  outcomes and baseline writer projections.
  Confirm the [module and connection-pool owners](./standards/engineering.md#architecture-baseline)
  and [public compatibility boundary](./standards/versioning.md#public-compatibility-promise).
  Verify unknown request outcomes cannot confirm work in the selected Native,
  Browser and SDK readers. [Adopted architecture](./adr/0016-shared-rust-core.md) ·
  [Design review](./research/clean-room-design-review.md)
- [ ] **Remaining ownership reductions.** Preserve platform queue retirement
  semantics and the destination writer's validation when sharing their owners.
  Review a full byte-tree wire change only with its concrete ownership benefit
  and regression cost; it is not a demonstrated runtime defect.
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
  establish that their Native endpoints participated in the media route.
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
- [ ] **Release mirror platform integration.** Verify a supported way to create
  the platform's Release tag or trigger its immediate synchronization during
  publication. [Mirror operations](./operations/github.md#atomgit-download-mirror) owns setup.
- [ ] **Blue-tinted sharing (#529).** The report has no source, codec, GPU or
  HDR/SDR details. Existing SDR conversion evidence cannot identify its cause;
  obtain a sender/receiver colour-bar or solid-colour comparison before changing
  bitrate, colour metadata or filters.
- [ ] **3.0 iOS/iPadOS room voice feedback.** With noise processing disabled on
  the phone/tablet, a computer listener reports mono sound. Check that device's
  raw capture channels against its received sound; the shared microphone,
  two-hop relay and per-person volume paths retain stereo in controlled input.
  [Media fidelity](./research/media-fidelity.md#30-room-microphone) owns the evidence.
- [ ] **Linux capture ends after selection (#499).** Follow
  [#499](https://github.com/TNTcraftHIM/Piik/issues/499) on niri/Wayland with
  GStreamer NVENC. The Browser report records capture ending before connection
  cleanup; obtain the native capture failure to distinguish the encoder and Portal.
- [ ] **Mouse input stops when Host Chrome is minimized (#502).** The v2.5.2
  diagnostics in [#502](https://github.com/TNTcraftHIM/Piik/issues/502) show
  the grant held and authorized mouse events arriving while Windows
  `SendInput` rejects a button event and the releases after it. On v2.8.0 the
  reporter still sees control stop after returning to the desktop, and states
  that physical mouse input still works and that restoring Host Chrome before
  disconnection restores control without a new grant. A local controlled
  Chrome trial did not reproduce the failure. Obtain a matching v2.8.0
  diagnostic on the reporter's machine, compare the input stage counters
  across the minimize/restore interval and distinguish mouse from keyboard
  input. Locate the OS rejection trigger before adding a desktop recovery; any
  such recovery restores the calling thread's desktop context and releases the
  handles it owns.
- [ ] **2.x: return LiveKit to an upstream pin.** Follow
  [upstream #5016](https://github.com/livekit/livekit/pull/5016). Once upstream
  supplies the allocator input Piik needs, verify recovery and remove the
  temporary replacement. [Dependency provenance](https://github.com/TNTcraftHIM/Piik/blob/eef70ffda0ffddce6aec109521ab70871e5b7c2f/internal/thirdparty/README.md#local-encoder-probe-demand)
  owns the patch and removal boundary.
- [ ] **Retire the vendored rtc-turn override.** Check an official release against
  Refresh nonce rotation and Piik relay operation before removing the override.
  [Native dependency provenance](../prototype/channel-native/README.md#rtc-dependency)
  owns its cause.
- [ ] **Return str0m to a published release.** Verify consent, ICE restart and
  Native/Browser interoperability against the candidate version using the
  [Native dependency checks](../prototype/channel-native/README.md#rtc-dependency).
- [ ] **Return portmapper to an upstream release.** Follow
  [upstream PR #268](https://github.com/n0-computer/net-tools/pull/268), then
  verify an official release containing the repair.
  [Native dependency provenance](../prototype/channel-native/README.md#rtc-dependency)
  owns the temporary pin and removal procedure.
- [ ] **GNOME cancellation cleanup submission.** Submit the independently
  verified Mutter repair when GitLab authentication is available, under the upstream
  contribution rules. The
  [network design](./research/channel-network-design.md#implementation-boundary)
  owns its cause and validation; Piik does not bundle a compositor fork.
- [ ] **2.x: return Pion to an upstream pin.** Follow
  [upstream #3668](https://github.com/pion/webrtc/pull/3668). Once upstream
  includes equivalent H.264 profile matching, verify the receiver and forwarding
  controls and remove the temporary replacement. [Dependency provenance](https://github.com/TNTcraftHIM/Piik/blob/eef70ffda0ffddce6aec109521ab70871e5b7c2f/internal/thirdparty/README.md#pion-h264-profile-matching)
  owns the patch and removal boundary.

## Next

- [ ] **Native proxy routing.** Define how HTTP and signaling use supported
  system and environment proxy settings, including direct access to App-owned
  listeners. Validate the destination boundary before enabling additional
  dependency proxy features.

- [ ] **Push-to-talk release behavior.** Compare the existing post-release
  transmission tail and click ramp with immediate gating before changing what
  speech is sent after key-up or focus loss.
- [ ] **Desktop background presentation.** Verify packaged Windows tray use during
  active sharing and voice, including background playback. Evaluate translucent
  floating surfaces with readable text; Browser picture-in-picture cannot
  promise desktop transparency.
- [ ] **Packaged App public invitation acceptance.** Use the packaged App and
  a real Quick Tunnel from an independent Viewer network. Verify that the new
  invitation works after explicit replacement and that the local room continues
  through replacement or tunnel exit.
- [ ] **Quiet topology improvement.** Run the matched lab control for one additional
  child on unmet demand. Compare admissions that preserve and impair receiver
  playback. Measure forwarding cost, silent relay loss and control recovery.
  Calibrate benefit and budgets on independent networks.
  The additional-child trial stays in the lab pending the owner's choice on
  retaining a decoded extra child without a reliable check for quality loss in
  the existing flows.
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
  Verify the Android NDK output-buffer size and offset contract against the
  binding and supported API levels before changing the encoder output reader.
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
- [ ] **Accept the unified 3.0 sharing experience.** Review the optional
  screen-centred view with the owner and repeat the first share on the release
  candidate. At integration, resolve main CI against the Rust release jobs and
  align the homepage, public source links, Pages guides, latest downloads and
  Demo with the published version. Pin historical 2.x references at the final
  2.x revision.
  Publish the 2.x pinning guidance and verify clear startup refusal for recognized
  incompatible configuration before changing the default major
  ([evidence](./research/container-tags.md)).
  End separate 2.x maintenance at the accepted 3.0 cutover. Decide
  separately whether to offer a short room-code locator.
- [ ] **3.0 playable-route improvement.** Define when a sustained limit warrants
  replacing a playable upstream and what proof of benefit the current switch
  owner needs. Account for disruption on a rejected trial and delayed natural
  recovery.
  [Controlled switch evidence](./research/network-lab.md#playable-route-improvement)
  Separately compare stable downstream senders during input replacement, measuring
  SDP, keyframes and visible gaps.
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
  changing the production search order. Run a physical pair across
  a network with a counter per destination on the present search order and
  default servers. Measure partial-observation recovery and the defaults from several
  regions. Then compare a wider bounded set that keeps each request's index
  and treats a step across a gap as unknown.
  [Allocator controls](./research/nat-traversal.md#allocator-prediction-controls)
  Verify interface-scoped mDNS candidate resolution before adding a resolver.
  Define optional Server-port STUN exposure and authenticated ICE dispatch before
  adding a discovery responder to its existing socket owner.
- [ ] **Codec capability and efficiency comparison.** Measure actual platform
  encoder/decoder and Browser capabilities, including AV1 and H.265.
  Compare hardware and software
  execution under CPU/GPU contention, separating capture/copy, encoding and
  network cost. Include compatible H.264 forwarding cost and sustained runtime
  adaptation. Actual GPU-contention measurements are still needed to establish
  hardware/software switching benefit. Review the
  [codec interoperability proposal](./research/webrtc-encoder-pool.md#proposed-codec-interoperability-boundary)
  before extending codec or conversion implementations.
  The page clamps size and rate independently of the codec: validate Native
  H.264 size/rate limits at encoder creation and resize before removing that
  clamp. Compare reversible manual codec changes through the actual sender
  before proposing live automatic selection.
- [ ] **Browser content and pool tradeoffs.** Compare text/motion hints through
  the actual startup, clone and pool paths. Compare pooled and ordinary
  Host/relay delivery at matching quality, separating sender encoding from
  receiver and measurement cost.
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
  Add the local website sign-in instruction to the Japanese, Korean
  and Traditional Chinese picker text.
  [Playback and authority boundaries](./research/channel-network-design.md#synchronized-video-sources) ·
  [Website evidence](./verification-status.md#current-evidence)
- [ ] **3.0 Native platform acceptance.** Complete same-room Windows/Android
  admission, two-way chat, Android image preview and live audio/video on the
  matched packages. Verify physical Android capture and media-path recovery,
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
  [Local OBS input](../prototype/channel-server/README.md#local-obs-input)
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
  the [platform-output gate](https://github.com/TNTcraftHIM/Piik/blob/main/docs/research/platform-output.md) passes.
- **Additional languages.** Review community catalogs and rendered UI through
  the [translation guide](./guide/translating.md).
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
