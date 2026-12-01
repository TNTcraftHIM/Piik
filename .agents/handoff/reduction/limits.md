# Limits the product has today whose documents give no reason

Each line: document and line | the limit | where the code enforces it. The documents keep these as description, since a document stays true to the code. Whether a limit itself stays is decided by the canon's rule: it names something outside the project that requires it, or a traced failure, or it goes.

## From job J01

# J01 limits: limits that stay as description

docs/standards/engineering.md:285 | the server enforces the deployment's forwarding policy even when a client requests more, and the interface shows the choice as locked | prototype/channel-server/src/main.rs:62-66 (`PIIK_CHANNEL_SERVICE_TRANSIT` and its three kind switches); the owner of the limit is prototype/channel-server/README.md#site-forwarding
docs/standards/documentation.md:90 | the documentation check fails on a broken link and on an instruction file over the loading limits (the document names no number; a repository tooling limit, not a product limit) | scripts/check-docs.mjs:27-28 `codexProjectDocMaxBytes = 32 * 1_024`, `hermesMinimumContextChars = 20_000`, applied to AGENTS.md and the ponytail skill at :35-63 and :141-152

## From job J02

# J02 limits: limits that stay as description

Format: `file:line | the limit | where the code enforces it`. "Not located"
means a short search of this tree did not find the enforcing code; the line
stays because the document describes the product, and whoever decides on the
limit should locate it first.

docs/status.md:28 | connecting an App leaves existing Browser rooms in their pages: a Browser room is not moved to the App | owner text prototype/channel-server/README.md:383-385 ("Existing Browser rooms remain in their pages and are not migrated"); no migration path exists in the code, so nothing enforces it
docs/todo.md:6 | macOS packaging is outside the 3.0 internal candidate | not enforced: scripts/app-package-targets.mjs:64-77 still defines `darwin-arm64` and `darwin-amd64` targets
docs/todo.md:51 | CSS drag regions are disabled in the Native caption | not located (no `app-region` rule under src/, prototype/, mobile/ or native/ outside third_party)
docs/todo.md:300 | a candidate of unknown provenance counts as preparation, not as a direct path | not located; record docs/research/nat-traversal.md
docs/todo.md:368 | the page clamps video size and rate independently of the codec | not located by name; the page's profile limits pass through src/client/channel/app-link.ts:774,880 and src/client/media/browser-encoding-producer.ts:233,256
docs/todo.md:415 | no separate first-connection pairing step between Browser and App; approval is per site (owner hold, no reason recorded) | absence of a feature; flow described at prototype/channel-server/README.md#local-app-link
docs/todo.md:427 | remote control uses the shared system mouse, no multi-cursor or pointer-ownership display (owner hold, no reason recorded) | absence of a feature; rules in docs/standards/remote-control.md
docs/todo.md:433 | published 2.x binds remote input to one process-wide source (owner hold, no reason recorded) | 2.x code, not in this tree
docs/todo.md:435 | no 32-bit Windows or Linux App package (owner hold, no reason recorded) | scripts/app-package-targets.mjs:9-77 lists no 32-bit target
docs/todo.md:437 | Windows App downloads are x64-only, no ARM64 (owner hold, no reason recorded) | scripts/app-package-targets.mjs:25-33 (`windows-amd64` is the only Windows target)
docs/todo.md:438 | public invitations use Cloudflare Quick Tunnel only (owner hold; alternatives in docs/research/cross-platform-client-runtime.md#alternative-invitation-providers) | scripts/app-package-targets.mjs `tunnelAsset` entries bundle only cloudflared
docs/todo.md:473 | the public Demo is P2P-only | deployment of the maintenance line, not in this tree; docs/operations/website.md#managed-hosting-assessment
docs/verification-status.md:83 | live sources without program-date-time and opaque native-only live sources are rejected for synchronized viewing | not located in this pass; rule in docs/research/channel-network-design.md#synchronized-video-sources
docs/verification-status.md:183 | full HDR and surround sound are outside this phase | docs/standards/media-quality.md (HDR-to-SDR only); enforcing code not located

## From job J03

# J03 limits: limits that stay as description

docs/standards/versioning.md:197-199 | Android `versionCode` is `major * 1000000 + minor * 1000 + patch`; the generator refuses a minor or patch above 999 and a code outside 1..2100000000 (the upper bound is Android's; the 999 cap follows from the formula) | scripts/app-package-targets.mjs:13-21 `androidVersionCode`
docs/standards/versioning.md:233-234 | an update notice links an App package only when the attachment's name is the fixed target name (or the SHA-suffixed name) and its URL is the provider's exact release download URL; otherwise it links the release page (no reason recorded) | src/client/lib/release-update.ts:42-60 `packageDownloadURL`
docs/standards/versioning.md:281-283 | at most two initial body transfers (GitHub and AtomGit, 64 KiB prefix each) race for one package; the winner continues | prototype/channel-server/src/app_update/download.rs:15 `PREFIX_BYTES`, :18 `SOURCES`, :170-195
docs/standards/versioning.md:109-110 | a major-version mismatch blocks the connection | the Domain join and App discovery handshake (`ProductVersion` in prototype/channel-core/src/wire.rs, `Command::Join`); stated with its reason (incompatible peers)
docs/standards/remote-control.md:37-38 | committed text insertion pauses while two or more grants coexist; physical keys stay available (no reason recorded in 3.0; the 2.x code said committed text reset the input sink and would release other players' held input, which the 3.0 `release_holds` no longer does) | prototype/channel-native/src/input/mod.rs:1259-1266 (text refused when another controller holds a grant) and :1301-1302 (`text` capability offered only when at most one grant exists)

## From job J04

# J04 limits: limits that stay as description

docs/standards/media-quality.md:29 | microphone gain, master voice volume and per-person volume range 0% to 200% (no source for the 200% ceiling) | src/client/lib/room-preferences.ts:39-41 `.max(2)`; src/client/channel/session.ts:3976 `Math.min(2, ...)`
docs/standards/media-quality.md:34 | room voice default ceiling 64 kbps (no source for the default) | prototype/channel-core/src/access.rs:61 `DEFAULT_VOICE_BITRATE = 64_000`; src/shared/core-limits.ts:15
docs/standards/media-quality.md:35 | room voice ceiling settable from 6 to 320 kbps (320 has a reason in the code comment; 6 is the Opus floor) | prototype/channel-core/src/access.rs:63-79 `supports_audio_send_bitrate`
docs/standards/media-quality.md:58-59 | the App-launched Host does not infer a native target from a title, and an ordinary Web Host does not probe localhost (no reason found in the record or the commit) | src/client/native/discovery.ts:38-47 (passive discovery stops unless local-network permission is granted); native target selection in src/client/channel/app-link.ts
docs/standards/media-quality.md:171-175 | three profiles 720p30 3 Mbps, 1080p30 5 Mbps, 1080p60 8 Mbps; 1080p30 is the default (no source for the bitrates) | src/client/media/quality.ts:125-133; src/shared/protocol.ts:63 `DEFAULT_QUALITY_SETTINGS`
docs/standards/media-quality.md:183 | capture admits integer 1..240 fps and 0.1..240 Mbps (240 Mbps is H.264 Level 5.2; the 0.1 Mbps floor and the 240 fps scheduling budget have no source) | src/client/media/quality.ts:77-78 `MIN_VIDEO_FRAMERATE`, `MIN_VIDEO_BITRATE`; :91-97 `VIDEO_CAPTURE_LIMITS`
docs/standards/media-quality.md:225 | 8192 pixels per axis (not a Level 5.2 figure; no source) | src/client/media/quality.ts:93; prototype/channel-native/src/capture/decoder_sps.rs:8 `MAX_CODED_AXIS_PIXELS`
docs/standards/media-quality.md:242 | a Native encoded access unit is limited to 4 MiB and a larger frame is rejected (no source; written twice) | prototype/channel-native/src/media.rs:102 `MAX_AU`, used by media/h264.rs, media/incoming.rs, capture/mf_software.rs and capture/process.rs; prototype/channel-native/src/capture/android/encoding.rs:170 literal `4 * 1024 * 1024`
docs/standards/media-quality.md:258-260 | the Browser codec selector is locked while sharing and not persisted (no reason given) | src/client/channel/components/ChannelShareControl.tsx:157 `encoderLocked`, :387
docs/standards/media-quality.md:268 | Browser Auto codec probe deadline is four seconds (no reason; the owner's decision in .agents/handoff/to-codex.md item 3 replaces the probe, not yet in code) | src/client/webrtc/video-codec-preflight.ts:21 `setTimeout(..., 4000)`
docs/standards/media-quality.md:285 | Native Auto allows four seconds for H.264 output before VP8 (no reason) | prototype/channel-native/src/media/local/encodings.rs:164 `Duration::from_secs(4)`
docs/standards/media-quality.md:427 | Host share volume 0% to 200%, 100% per share (no source for 200%) | src/client/locales/en.ts:881 copy; share gain in src/client/channel/session.ts
docs/standards/media-quality.md:433 | Viewer local gain 0% to 200% (no source for 200%) | src/client/locales/en.ts:880 copy; src/client/media/viewer-audio.ts gain
docs/standards/media-quality.md:448 | source audio shortcuts 64/128/192 kbps and 128 kbps default (no source) | src/client/channel/session.ts:3762 and src/client/channel/app-link.ts:783 `?? 128_000`

## From job J05

# J05 limits: limits that stay as description

docs/standards/visual-language.md:325 | an embedded action moves down 2 px on press (no source for the distance) | src/client/components/living/button.css:17 `--control-press-transform: translateY(2px)`
docs/standards/visual-language.md:381 | room-list line 28 px for fine pointers (no source; the 24 px chevron width beside it follows WCAG 2.5.8) | src/client/channel/components/channel-room-item.css:41 `--room-line: 28px`, disclosure 16 px plus `--room-list-inset: 8px` (src/client/pages/channel-living.css:338)
docs/standards/visual-language.md:531 | touch long-press opens guidance after a 500 ms hold (no source; two owners hold the same number) | src/client/components/living/use-touch-hold.ts:3 `LONG_PRESS_MS = 500`; src/client/remote-control/touchpad.ts:5 `REMOTE_TOUCH_HOLD_MS = 500`
docs/standards/visual-language.md:542 | mouse hover opens guidance after 500 ms, with a 160 ms crossing grace (the W3C hover/focus source covers the behaviour, not the numbers) | src/client/components/living/Tooltip.tsx:41 `HOVER_ENTER_MS = 500`, :45 `HOVER_EXIT_GRACE_MS = 160`
docs/standards/visual-language.md:665 | a parked virtual-joystick handle is a 44 px touch target (no source named) | src/client/components/living/remote-control.css:285-286 `width: 44px; height: 44px`
docs/standards/visual-language.md:925 | waiting captions rotate every fifteen visible seconds (the document calls it a product choice; no source) | src/client/ui/text-rotation.ts:1 `TEXT_ROTATION_INTERVAL_MS = 15_000`
docs/standards/visual-language.md:1075 | comic demonstrations and progress share a 3.2-second beat (no source; two owners hold the same number) | src/client/components/living/comic-presentation.ts:95 `"--comic-duration": "3.2s"`; src/client/styles.css:1475 `lrComicBlink 3.2s`

## From job J06

# J06 limits: product limits that stay as description

docs/adr/0018-quiet-topology-improvement.md:14 | forwarding capacity is a peer count with a default of two | prototype/channel-core/src/access.rs:67 `DEFAULT_RELAY_CAPACITY: u8 = 2`
docs/adr/0014-browser-node-local-encoding-pool.md:67 | local transport startup of a Browser encoding producer is bounded so a stalled producer yields to ordinary encoding before the route deadline (the document names no number) | src/client/media/browser-encoding-producer.ts:17 `LOCAL_CONNECTION_TIMEOUT_MS = 8_000`
docs/adr/0013-embedded-node-local-media.md:61 | physical codec slots are bounded by endpoint admission | Native endpoint admission (prototype/channel-native; not traced to one constant in this pass)

## From job J07

# J07 limits: product limits kept as description (W09)

file:line | the limit | where the code enforces it

docs/research/channel-forwarding-plan.md:105 | an attempt involving UDP preparation: at most two attempts per endpoint | prototype/channel-core/src/transport.rs `ENDPOINT_ATTEMPT_LIMIT = 2`; applied when either endpoint `can_prepare_udp` (channel/discovery.rs `limit_endpoint_attempts`)
docs/research/channel-forwarding-plan.md:106 | standby discovery runs one attempt at a time | prototype/channel-core/src/transport.rs `reconcile_with_standby` keeps one pending Room/Channel-interest attempt (`standby.into_iter().skip(1)` released)
docs/research/channel-forwarding-plan.md:148 | ordinary endpoint admits up to 64 pending or established pairs (no reason in any record; network-lab only measures the idle cost at 64) | prototype/channel-core/src/transport.rs `PAIR_DEGREE_LIMIT = 64`
docs/research/channel-forwarding-plan.md:150 | registered service admits up to MAX_SESSIONS minus one (127) | prototype/channel-core/src/channel/discovery.rs (degree limit for the service), identity.rs `MAX_SESSIONS = 128`
docs/research/channel-forwarding-plan.md:161 | retry cooldown on a failed required pair (5 s, number stated in channel-network-design.md:689) | prototype/channel-core/src/transport.rs `REQUIRED_RETRY_MS = 5_000`
docs/research/channel-forwarding-plan.md:165 | discovery advice is dropped beyond what fits in the HostOutput command | prototype/channel-core/src/host.rs `HostOutput::within_domain_frame`, wire.rs `CHANNEL_MESSAGE_BYTES`
docs/research/channel-forwarding-plan.md:400 | each discovery trial has its own deadline (20 s, number not in the docs) | prototype/channel-core/src/transport.rs `DISCOVERY_TIMEOUT_MS = 20_000`
docs/research/channel-forwarding-plan.md:268 | reduced screen fanout keeps authorized branches until the screen preparation deadline (20 s) | prototype/channel-core/src/room.rs `reduction_at + SCREEN_PREPARE_MS`; publication.rs `SCREEN_PREPARE_MS = 20_000`
docs/research/channel-network-design.md:209 | only the sharer changes common play, pause, position and speed | room watch activity commands (src/client/channel/watch-playback.ts, channel-core watch activity)
docs/research/channel-network-design.md:246 | Native live HLS playlist must fit one 64 KiB read; larger live playlists, missing PDT and LL-HLS unsupported | prototype/channel-core/src/watch_delivery.rs `WATCH_WINDOW_BYTES = 64 * 1024`
docs/research/channel-network-design.md:291 | direct sources limited to MP4/WebM/Ogg, HLS and static unencrypted DASH | src/client/channel/watch-plan.ts; prototype/channel-mpd
docs/research/channel-network-design.md:324 | each eligible receiving route tried once per automatic join | src/client/channel/watch-plan.ts
docs/research/channel-network-design.md:383 | official embed only for YouTube and single public on-demand peertube.tv videos | shared Web UI website source handling (src/client)
docs/research/channel-network-design.md:420 | dynamic, protected and externally expanded DASH manifests unsupported | prototype/channel-mpd (README owns the budget)
docs/research/channel-network-design.md:451 | custom playback buffer target 0..4000 ms | src/client/media/viewer-playback.ts `SCREEN_BUFFER_TARGET_MAX_MS = 4_000`
docs/research/channel-network-design.md:522 | site forwarding disabled by default | prototype/channel-server/src/main.rs `PIIK_CHANNEL_SERVICE_TRANSIT`
docs/research/channel-network-design.md:552 | room default fanout one to twenty, default two | prototype/channel-core/src/access.rs `MAX_RELAY_CAPACITY = 20`, `DEFAULT_RELAY_CAPACITY = 2` (validated in access.rs, backup.rs, channel.rs, host.rs)
docs/research/channel-network-design.md:689 | failed required pair eligible again after a five-second cooldown | prototype/channel-core/src/transport.rs `REQUIRED_RETRY_MS = 5_000`
docs/research/channel-network-design.md:690 | five-second room repair wake | prototype/channel-core/src/room.rs `REQUIRED_REPAIR_MS = 5_000`
docs/research/channel-network-design.md:714 | App Local uses LAN Binding-only STUN, no public STUN | App Local STUN listener (prototype/channel-native, App composition)
docs/research/channel-network-design.md:723 | wildcard listeners exclude loopback from ICE/STUN discovery | prototype/channel-native/src/peer/transport.rs candidate discovery
docs/research/channel-network-design.md:732 | at most 16 linear candidate hypotheses from three observations | prototype/channel-core/src/channel/discovery.rs (`< 16`), src/client/webrtc/linear-ice-candidate.ts (`>= 16`)
docs/research/channel-network-design.md:736 | linear prediction ends at connection or five seconds | src/client/webrtc/linear-ice-candidate.ts; prototype/channel-native/src/peer/preparation.rs
docs/research/channel-network-design.md:744 | up to three STUN destinations per survey | prototype/channel-native/src/peer/preparation.rs `survey_source`
docs/research/channel-network-design.md:754 | coordinated preparation completes within five seconds | prototype/channel-native/src/peer/preparation.rs `Duration::from_secs(5)`
docs/research/channel-network-design.md:760 | Native connection twenty-second ceiling | prototype/channel-native/src/peer.rs `Duration::from_secs(20)`
docs/research/channel-network-design.md:768 | random preparation: 256 sockets, 1,024 ports, 1,032 requests, 16 replies, 2 ms mean spacing | prototype/channel-native/src/peer/preparation.rs `RANDOM_PORTS`, `RANDOM_TARGETS`, `RANDOM_REQUEST_BUDGET`, `RANDOM_REPLY_BUDGET`, `RANDOM_PACKET_INTERVAL` (evidence: nat-traversal.md#random-mapping-collision-control)
docs/research/channel-network-design.md:774 | at most two random preparations per process; refusal does not queue | prototype/channel-native/src/peer/preparation.rs `RANDOM_PREPARATIONS: Semaphore::const_new(2)`
docs/research/channel-network-design.md:894 | one 20-second signaling recovery deadline | prototype/channel-core/src/identity.rs `RECOVERY_MS = 20_000`
docs/research/channel-network-design.md:1095 | one software-encoder replacement after an explicit hardware MFT failure | prototype/channel-native/src/capture/process.rs, mf_common.rs (commit ceb1534a, no reason recorded)

## From job J08

# J08 limits: product limits kept as description (W08)

file:line | the limit | where the code enforces it

docs/research/channel-storage-and-identity.md:57 | full profiles and the offline directory are read in bounded batches (32 per page; the number is not in the document) | prototype/channel-core/src/identity.rs:12 `PROFILE_PAGE_SIZE = 32`
docs/research/channel-storage-and-identity.md:208 | each writer binding retains at most 64 reply owners | prototype/channel-core/src/remote.rs:690 literal `binding.replies.len() >= 64`, rejected as `room_busy` (remote.rs:691)
docs/research/channel-storage-and-identity.md:216 | a history page holds at most 50 records and 256 KiB of serialized message data | prototype/channel-core/src/history.rs:17-18 `HISTORY_PAGE`, `HISTORY_PAGE_BYTES`
docs/research/channel-storage-and-identity.md:219 | the Browser reading window is bounded by 4 MiB and the record limit (1000 records; the number is not in the document) | src/client/channel/message-history.ts:43 `maxHistoryBytes`; prototype/channel-core/src/history.rs:16 `HISTORY_WINDOW = 1000`
docs/research/channel-storage-and-identity.md:323 | file and forwarded webpage delivery keep bounded request metadata before a grant or plan arrives (32 pending ranges of 64 KiB; numbers not in the document) | prototype/channel-core/src/file_delivery.rs:11-12 `FILE_RANGE_BYTES`, `FILE_MAX_PENDING_RANGES`
docs/research/channel-storage-and-identity.md:419 | the Browser file cache keeps at most 256 files and 256 MiB, oldest reclaimed first | prototype/channel-core/src/attachment.rs:42-43 `max_retained_bytes`, `max_retained_files`
docs/research/channel-storage-and-identity.md:439 | a thumbnail's longer edge is at most 1280 px (the 512 KiB budget has its reason in the document; 1280 px has none) | prototype/channel-core/src/attachment.rs:37-38 `max_inline_image_bytes`, `max_inline_image_edge`
docs/research/channel-storage-and-identity.md:449 | control operations use a 10-second confirmation deadline (conversation operations use 30 seconds, with a traced reason) | src/client/channel/session.ts:1034 `30000 : 10000`
docs/research/channel-storage-and-identity.md:456 | live sends require the thumbnail role and reject original bytes supplied as a thumbnail | prototype/channel-core/src/history.rs:292-305 (`allow_legacy_images` false rejects `original` and a rendition whose digest equals the attachment)
docs/research/channel-storage-and-identity.md:494 | the channel keeps a bounded recovery registration for an offline room | prototype/channel-core/src/channel.rs (restorable rooms in the domain header); the bound is not named in the document
docs/research/channel-storage-and-identity.md:547 | a room archive's retained-file inventory has count and aggregate-byte budgets; exceeding either fails the export | prototype/channel-core/src/attachment.rs:42-43 (same retained-file limits, presumably) and prototype/channel-core/src/backup.rs
docs/research/channel-storage-and-identity.md:552 | one Native export copy runs per session; another gets `room_busy` | prototype/channel-native/src/session.rs:3083
docs/research/channel-storage-and-identity.md:565 | each site-archive user record keeps a byte bound (4 MiB; the number is not in the document) | prototype/channel-core/src/backup.rs:14 `RECORD_BYTES`
docs/research/channel-storage-and-identity.md:587 | stores and archives reject unrecognized content at the typed read boundary | typed serde readers in prototype/channel-core/src (storage, backup); no outside requirement or traced failure named
docs/research/browser-local-encoding-pool.md:99 | the encoded output queue holds at most four frames before it discards the dependency chain and requests recovery | src/client/media/browser-encoding-output.ts:31 `MAX_QUEUED_FRAMES = 4`
docs/research/browser-local-encoding-pool.md:93 | the pool samples budgets every 500 ms | src/client/media/browser-encoding-pool.ts:41 `BUDGET_SAMPLE_MS = 500`
docs/research/browser-local-encoding-pool.md (removed run) | a producer's local connection times out after eight seconds and yields to ordinary encoding; ADR-0014 item 6 gives the reason for a bound (before the outer route deadline), nothing gives the number | src/client/media/browser-encoding-producer.ts:17 `LOCAL_CONNECTION_TIMEOUT_MS = 8_000`

## From job J09

# J09 limits: product limits kept as description (W10)

file:line | the limit | where the code enforces it

docs/research/cross-platform-client-runtime.md:14 | the App's loopback discovery port is the first free one of 39721-39730; no reason is recorded for the range | prototype/channel-server/src/app.rs `listen` (`for port in 39721..=39730`)
docs/research/cross-platform-client-runtime.md:64 | the WebView shell exposes no generic Native command bridge to remote sites; the security reason is implied, not recorded | prototype/channel-server/src/app_windows.rs and app_windows/page.rs `with_ipc_handler` (remote page messages capped at 65,536 bytes and routed as PageMessage only)
docs/research/cross-platform-client-runtime.md:96 | public-invitation startup has a 30-second budget for registration and the first reachability answer; no reason is recorded for 30 s | prototype/channel-server/src/app_tunnel.rs:21 `STARTUP_TIMEOUT`
docs/research/media-fidelity.md:91 | enabling stronger microphone suppression without AudioWorklet fails instead of falling back to ordinary processing | src/client/media/microphone-input.ts:67 (`voice_noise_processing_unsupported`)
docs/research/nat-traversal.md:48 | Native UDP preparation lives five seconds, survey and search included; the network model also states it without a reason | prototype/channel-native/src/peer/preparation.rs:99 `Duration::from_secs(5)`
docs/research/nat-traversal.md:156 | the random-port search targets ports 1024-65535 only; no reason (for example RFC 4787 port-range guidance) is recorded | prototype/channel-native/src/peer/preparation.rs:469 `FIRST_PORT = 1024`; wire.rs `valid()` port >= 1024
docs/research/nat-traversal.md:295 | the STUN survey window is capped at 1.5 seconds; no reason is recorded | prototype/channel-native/src/peer/preparation.rs:354 `Duration::from_millis(1500)`
(stated in the network model, not in J09's documents) | stable/sequential preparation sends at most 64 check packets, initial and triggered together; the control at nat-traversal.md:96 only shows 64 sufficed once | prototype/channel-native/src/peer/preparation.rs:37 `CHECK_PACKET_BUDGET = 64`
(stated in the network model, not in J09's documents) | at most two random preparations run per process; busy peers fall back to ordinary ICE | prototype/channel-native/src/peer/preparation.rs:49 `RANDOM_PREPARATIONS = Semaphore::const_new(2)`

## From job J10

# J10 limits: product limits kept as description (W11)

file:line | the limit | where the code enforces it

docs/research/room-interactions.md:25 | one interaction per 800 ms per session; one pending send; no reason recorded for 800 ms | prototype/channel-core/src/conversation.rs `INTERACTION_INTERVAL_MS`, room.rs `next_interaction_at`; src/shared/core-limits.ts; src/client/lib/room-interactions.ts `startCooldown`
docs/research/room-interactions.md:27 | an unconfirmed interaction send releases its control after 5 s; no reason recorded for 5 s | src/client/lib/room-interactions.ts `send` (`setTimeout(..., 5000)`)
docs/research/room-interactions.md:30 | the page keeps the latest 1,000 messages and at most eight reaction effects of 2.4 s; no reason recorded | src/client/lib/room-interactions.ts `CHAT_HISTORY_LIMIT`, `reactions.slice(-7)`; src/shared/room-interactions.ts `REACTION_DURATION_MS`
docs/research/room-interactions.md:34 | danmaku text cut to 280 code points, three lanes, 6 s at normal speed, scale 80-130 %, opacity 40-100 %, speed 0.5-1.5x; no reason recorded | src/shared/room-interactions.ts `MAX_CHAT_CODE_POINTS`; src/client/channel/room-reader.ts; src/client/lib/room-interactions.ts `CHAT_OVERLAY_LANES`, `CHAT_OVERLAY_DURATION_MS`; src/client/lib/room-preferences.ts `CHAT_OVERLAY_LIMITS`
docs/research/room-interactions.md:138 | feedback sounds off by default; one AudioContext and one cue at a time; no reason recorded | src/client/lib/room-preferences.ts `feedbackSound` default; src/client/channel/feedback-audio.ts
docs/research/room-interactions.md:149 | custom feedback clip at most 256 KiB and 3 s; no reason recorded | src/client/channel/feedback-clip.ts `FEEDBACK_CLIP_MAX_BYTES`, `FEEDBACK_CLIP_MAX_DURATION`
docs/research/room-interactions.md:247 | remote-control password: one attempt per second per source; no reason recorded | prototype/channel-native/src/input/mod.rs `password_retry`
docs/research/room-interactions.md:264 | remote control ends when no input surface is visible, video is paused or in native PiP/fullscreen; no reason recorded | src/client/remote-control/ (input session and playback surface)
docs/research/room-interactions.md:270 | touch pinch zoom up to 4x (down to 0.5x); no reason recorded | src/client/remote-control/viewport.ts (`Math.min(4, ...)`)
docs/research/room-interactions.md:272 | committed remote text at most 2 KiB UTF-8 (reason: fits the input queue); stated twice in code | src/shared/core-limits.ts `REMOTE_TEXT_BYTES`; prototype/channel-core/src/input.rs `INPUT_TEXT_BYTES`
docs/research/room-interactions.md:330 | virtual gamepads only on Windows, at most four; no reason recorded for four | prototype/channel-native/src/input/gamepad.rs `MAX_PADS`, `#[cfg(not(target_os = "windows"))] bail!("gamepad_unavailable")`
docs/research/room-interactions.md:345 | one standard-mapped controller per page, reported at up to 60 Hz; no reason recorded | src/client/remote-control/gamepad.ts (`1000 / 60`)
docs/research/server-hosting-plan.md:49 | at most 32 live rooms per channel; no reason recorded | prototype/channel-core/src/channel.rs `MAX_ACTIVE_ROOMS`
docs/research/server-hosting-plan.md:53 | at most 64 directory entries (live set plus an equal recovery set, per the code comment) | prototype/channel-core/src/channel.rs `MAX_ROOMS`; src/shared/core-limits.ts `CHANNEL_ROOM_LIMIT`
docs/research/server-hosting-plan.md:70 | message thumbnail at most 512 KiB and 1280 px on its longer edge; no reason recorded | prototype/channel-core/src/attachment.rs `ATTACHMENT_LIMITS.max_inline_image_bytes`, `max_inline_image_edge`
docs/research/network-lab.md:107 | the `recovery` control requires decoding within 30 s (a test acceptance bound, not a product limit); no reason recorded | scripts/network-lab.ts `cases.recovery`
docs/research/network-lab.md:135 | LAB logs and captures kept seven days (CI setting, not a product limit); no reason recorded | .github/workflows/repository-hygiene.yml `retention-days: 7`

## From job J11

# J11 limits: product limits kept as description (W12)

file:line | the limit | where the code enforces it

docs/research/topology-improvement-design.md:167 | room default of two downstream connections (voice fan-out is bounded by it); no reason recorded for 2 | prototype/channel-core/src/access.rs:70 `DEFAULT_RELAY_CAPACITY = 2`, exported in prototype/channel-browser/src/lib.rs:442
docs/research/webrtc-encoder-pool.md:38 | a new or replacement local H264 encoder must supply SPS and PPS before its first IDR; no reason recorded beside it | prototype/channel-native/src/capture/process.rs:682 (test `child_replacement_..._requires_a_fresh_independent_au`), capture/macos/tests.rs:127
docs/research/webrtc-encoder-pool.md:39 | a rejected encoder replacement leaves the existing producer running; no reason recorded | not located in this pass; the Native capture replacement path in prototype/channel-native/src/capture/ is the likely owner
docs/research/realtime-quality-adaptation.md:144 | Browser senders hold `maintain-resolution` until five encoded frames of the current source, including after source replacement; the replacement runs found no restriction on established VP8 connections, so protection after replacement has no traced failure | src/client/media/quality.ts:76 `STARTUP_VIDEO_ENCODED_FRAMES = 5`, quality.ts:446; src/client/media/browser-encoding-producer.ts:74,175

## From job J12

# J12 limits: limits that stay as description

docs/deployment.md:35 | the owner link expires after 60 seconds and is redeemed once | prototype/channel-server/src/domain.rs:712 `LAUNCH_TIMEOUT` (comment: time for an external browser to start)
docs/guide/getting-started.md:166 | an unsent draft does not survive a page refresh; captures and voice do not restart when a page or App reopens | page state of the Web client; no single enforcing line located
docs/guide/network.md:117, docs/guide/troubleshooting.md:129 | the App's mode (Local network / Public address) is fixed while it runs; switching needs a quit and reopen | prototype/channel-server/src/app_sites.rs `set_started` records the mode at site start
docs/guide/troubleshooting.md:206 | the Local-network HTTPS certificate is regenerated at each App start and not saved | prototype/channel-server/src/web.rs:85-86 `rcgen::generate_simple_self_signed`
docs/guide/troubleshooting.md:284 | a 3.0 build refuses data saved by another build (`unsupported_storage_version`) | prototype/channel-core/src/storage.rs, prototype/channel-core/src/storage/domain.rs, prototype/channel-browser/src/room-host.ts
docs/guide/troubleshooting.md:332 | the App answers one request at a time and reports a busy request | `channel.error.busy` in src/client/locales/en.ts; enforcing line not located
docs/guide/remote-control.md:20 | remote input pauses while another window than the shared one is active | prototype/channel-native input route (not located to a line)
docs/guide/remote-control.md:24 | remote control needs an HTTPS or localhost viewing page | src/client/remote-control/input-route.ts uses `crypto.subtle` (Web Crypto needs a secure context)
docs/guide/remote-control.md:26 | Browser and camera capture and Android cannot receive remote input | App-capture-only input route; enforcing line not located
docs/guide/remote-control.md:32 | simultaneous control starts off per source; changing it ends current requests and grants | not located
docs/guide/remote-control.md:44 | text insertion only with one approved Viewer | not located
docs/guide/remote-control.md:53 | Piik bundles no third-party gamepad SDK or driver | packaging scripts (nothing bundled)
docs/guide/remote-control.md:59 | Linux virtual gamepads are not enabled | prototype/channel-native/src/input/gamepad.rs (Windows backend only)
docs/guide/remote-control.md:62 | one controller per remote player, the first with the browser's standard mapping | not located
docs/guide/remote-control.md:79 | four controller slots on Windows | prototype/channel-native/src/input/gamepad.rs:14 `MAX_PADS = 4` (XInput's own limit)
docs/guide/remote-control.md:102-105 | changing source ends control; control never turns on automatically; control passwords are not saved | not located
docs/guide/room-tools.md:8 | the site owner needs room access to open a private room | room admission model; not located to a line
docs/guide/room-tools.md:48 | a per-room direct recipient limit | `screen.directLimit` copy; room settings in src/client/channel
docs/guide/room-tools.md:57 | forwarding for others has one limit per page or App, counted separately for screens, voice and files | not located
docs/guide/room-tools.md:63-64 | public access does not grant private access; resetting an invitation does not revoke admitted users | `invite.room.resetNote` copy; room host
docs/guide/room-tools.md:69 | "Ask members without a nickname" is off by default | not located
docs/guide/room-tools.md:107 | a cooldown between reaction clicks | src/shared/core-limits.ts:28 `INTERACTION_INTERVAL_MS = 800`
docs/guide/room-tools.md:116 | messages up to 2,000 characters | prototype/channel-core/src/history.rs:21 `MESSAGE_TEXT_CHARS`
docs/guide/room-tools.md:156 | feedback sounds start off | not located
docs/guide/room-tools.md:163 | system fullscreen and picture in picture show no chat overlay | browser-native video surfaces (platform)
docs/guide/room-tools.md:165 | custom sound up to 256 KiB and three seconds | src/client/channel/feedback-clip.ts:3-4
docs/guide/sharing.md:22 | iPhone/iPad screen sharing needs Safari on iOS/iPadOS 27 or later | no version gate in code; feature detection only (src/client/channel/components/ChannelShareControl.tsx:136, src/client/media/quality.ts:257); no source for the version
docs/guide/sharing.md:39 | hiding a picture releases its remote control | not located
docs/guide/sharing.md:64 | page-synced watching needs each viewer's own Windows App | not located
docs/guide/sharing.md:76 | the video codec is fixed while sharing | src/client/channel/components/ChannelShareControl.tsx:157 `encoderLocked` ("Fixed while sharing")
docs/guide/sharing.md:100 | microphone commentary starts off for each share | not located
docs/guide/sharing.md:109 | while one camera shares, the others are listed by name only | not located
docs/guide/sharing.md:121-125 | a specific playback device cannot be combined with application exclusion | Windows App capture; not located
docs/guide/translating.md:7 | English and Simplified Chinese catalogs are complete; other catalogs fall back to English | tests/copy.test.ts:97-101 and :86

## From job J13

# J13 limits: limits that stay as description

README.md:3,13,37 and README.zh-CN.md:3,13,35 | "up to 20 viewers/friends" on the landing page | published 2.x room cap; in 3.0 there is no hard cap, only the 20-user acceptance scale stated at prototype/channel-server/README.md:860 (network design delegates it there); `MAX_RELAY_CAPACITY = 20` in prototype/channel-core/src/access.rs:69 is a relay capacity, not a room cap
cmd/piik-app/README.md:38-40 (zh 31-32) | a running site's setup cannot be changed; quit and reopen to choose **Change settings** | prototype/channel-server/src/app_sites.rs `set_started` records the mode at site start (same limit as J12's guide entry)
cmd/piik-app/README.md:96-97 (zh 73-74) | App approval applies to one exact site origin; another address or browser needs its own step | per-origin approval namespace, prototype/channel-server/README.md "Local App Link" (separate namespace per approved origin)
cmd/piik-app/DEVELOPMENT.md:33 | App packages contain no optional input SDKs or drivers (ViGEmBus) | packaging scripts; prototype/channel-native/README.md states Piik bundles or installs neither driver nor client DLL
mobile/README.md:4 | Android 10 (API 29) or later, ARM64 and x64 | mobile/android/app/build.gradle:6 `minSdk 29`; scripts/build-android.mjs:166 `--target=${rust}29`
mobile/README.md:26 | a cancelled Android picker selection cannot claim a later capture request | Android shell capture request handling; enforcing line not located
mobile/README.md:32 | Android exposes no controlled keyboard/mouse endpoint | no Android input backend in prototype/channel-native/src/input
mobile/README.md:49, mobile/cloudflared/README.md:32 | 16 KB ELF LOAD alignment and PIE for Android native code | scripts/build-android.mjs:127,135,166,177
prototype/channel-mpd/README.md:3, :21 | only immutable, clear, static MPDs; descriptors outside the supported audio/video presentation return unsupported-manifest | prototype/channel-mpd resolver; docs/research/channel-network-design.md "Synchronized Video Sources" lists dynamic, protected and externally expanded manifests as unsupported
prototype/channel-mpd/README.md:16 | QuickJS heap 64 MiB and stack 1 MiB | prototype/channel-server/src/app_page/mpd_native.rs:34-35
prototype/channel-browser/node/README.md:142 | avatar data URL at most 24 KiB, PNG or WebP | prototype/channel-core/src/wire.rs:380 `IDENTITY_IMAGE_URL_BYTES`
prototype/channel-browser/node/README.md:147 | history page up to 50 messages and 256 KiB | prototype/channel-core/src/history.rs:17-18 `HISTORY_PAGE`, `HISTORY_PAGE_BYTES`
prototype/channel-browser/node/README.md:203 | a chat nonce holds 1 to 128 bytes | prototype/channel-core/src/history.rs:311 `valid_id`, wire.rs:10 `ID_BYTES`
prototype/channel-browser/node/README.md:221 | reaction IDs outside the Host's list are rejected (`invalid_interaction`); reactions are rate limited | prototype/channel-core/src/room.rs:665-666 `INTERACTION_REACTIONS`; prototype/channel-core/src/access.rs:260 `rate_limited`
prototype/channel-browser/node/README.md:216-226 | reaction nonces are numbered by the client; callers cannot choose them | prototype/channel-browser/node/text-participant.ts:306,324 `reactionNonce`
prototype/channel-browser/node/README.md:248 | unknown signed conversation record types are rejected | shared Core verifier (prototype/channel-core conversation verification)
prototype/channel-browser/node/README.md:89-92 | `createRoom()` rejects with `room_writer_required` on a site that is not hosted, before sending | prototype/channel-browser/node/text-participant.ts:183
prototype/channel-native/README.md:74 | Linux App packages require glibc 2.39+ and GStreamer 1.20+ | Linux package build host and GStreamer bindings; no source for the floors given
prototype/channel-native/README.md:129 | up to four approved gamepads | prototype/channel-native/src/input/gamepad.rs:14 `MAX_PADS`
prototype/channel-native/README.md:163-164 | source preview JPEG within 320x180 and 64 KiB; two-second first-frame deadline | prototype/channel-native/src/capture/preview.rs:11,14 `MAX_PREVIEW_BYTES`, `FRAME_TIMEOUT`
prototype/channel-server/README.md:77-78 | hosted channel backups restore only on a standalone Server; App starts and restores lightweight channels only | Server/App composition; enforcing line not located
prototype/channel-server/README.md:89 | forwarding switches accept only lowercase `true` or `false` | Server environment parsing; enforcing line not located
prototype/channel-server/README.md:105 | the room forwarding setting returns to its default when the room is copied | room copy import; enforcing line not located
prototype/channel-server/README.md:135-136 | one room restore or copy import at a time; history ZIP up to one eighth of free scratch space | prototype/channel-server/src/backup.rs `SCRATCH_HEADROOM_FACTOR = 8` and its single-slot semaphore
prototype/channel-server/README.md:156 | owner link valid 60 seconds, used once | prototype/channel-server/src/domain.rs:712 `LAUNCH_TIMEOUT`
prototype/channel-server/README.md:247 | public UDP address accepts IP:port, not a hostname; resolution or bind failure stops startup | Server UDP configuration; enforcing line not located
prototype/channel-server/README.md:471-472 | OBS input cancellation is disabled while a source change commits | OBS/WHIP settings panel; enforcing line not located
prototype/channel-server/README.md:509-513 | forwarding supports finite files, HLS VOD and clear static DASH; live, dynamic DASH and DRM are outside it | watch forwarding in prototype/channel-native/src/watch.rs and prototype/channel-mpd
prototype/channel-server/README.md:524 | App report keeps up to 256 connection pairs | prototype/channel-native/src/diagnostics.rs `MAX_PAIRS`
prototype/channel-server/README.md:527-531 | checkpoint keeps 128 stages, written once a second, within 128 KiB | prototype/channel-server/src/app_session_history.rs `MAX_BYTES`
prototype/channel-server/README.md:548 | Browser page keeps 512 events per kind and 8 MiB | src/client/lib/debug.ts `MAX_EVENTS_PER_KIND`, `MAX_BYTES`
prototype/channel-server/README.md:571 | latest 8,192 SDK admission samples | prototype/channel-native/src/diagnostics.rs `MAX_RECORDS`
prototype/channel-server/README.md:631-634 | history pages of 50, reading window 1,000, 2,000 characters and eight attachments per message | prototype/channel-core/src/history.rs `HISTORY_PAGE`, `HISTORY_WINDOW`, `MESSAGE_TEXT_CHARS`; attachment limits `max_attachments_per_message`
prototype/channel-server/README.md:648 | microphone and listening gain 0% to 200% | local preference controls in src/client; enforcing line not located
prototype/channel-server/README.md:674 | 20 seconds per picture-preparation attempt | prototype/channel-core/src/publication.rs `SCREEN_PREPARE_MS`
prototype/channel-server/README.md:843 | a receiving Browser needs secure-context file storage (OPFS); no in-memory whole-file fallback | Browser file sink
prototype/channel-server/README.md:855-866 | 128 live endpoints, 32 active room bindings, 64 room identities, one screen and one voice source per endpoint per room, profile pages of 32, backup records up to 4 MiB | prototype/channel-core identity.rs `MAX_SESSIONS`, `PROFILE_PAGE_SIZE`; channel.rs `MAX_ACTIVE_ROOMS`, `MAX_ROOMS`; prototype/channel-core/src/backup.rs `RECORD_BYTES`
