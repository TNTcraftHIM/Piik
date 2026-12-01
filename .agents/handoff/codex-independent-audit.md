# Independent mechanism audit

Baseline: `52c7d22ec4cf624ae8b5e414b496497868100676`.
This review was written before reading the other reviewer's results. The known
restriction-ledger index was used to exclude repeated findings. This packet
records review findings, not new product requirements; retire it after comparison.

## App, windows and invitations

| Finding | Actual path and consequence | Smallest candidate correction | Evidence boundary |
| --- | --- | --- | --- |
| A1: usable IPv6 is removed before local HTTPS binding | `web.rs::lan_addresses` accepts only `IpAddr::V4`. `app_domain.rs::local_https` requires membership in that list, although `LanHttps::bind` already accepts `IpAddr` and issues its certificate for that address. | Let selection and admission use the same eligible unicast addresses as the binder. Scoped link-local addresses need their own interface identity. | Confirmed source restriction; actual IPv6 LAN/certificate onboarding untested. |
| A2: a stable invitation discards changed approval state | `AppLauncherPage::readState` receives the full launcher snapshot, but returns early when only `state.invitation` matches the last read. Grant/revoke in another launcher can leave this window's displayed sites and approval state stale until focus refresh. | Apply the authoritative fields that the page renders; remove the invitation-only equality shortcut. | Confirmed data flow. Enforcement remains with the App; this does not demonstrate unauthorized access. |
| A3: an oversized diagnostic record ends the carrier | `app_tunnel.rs::log_line` returns an error above 64 KiB. `supervise` propagates it and drops the `kill_on_drop` child, including after registration. | Keep parsing memory finite while skipping an oversized record to its delimiter. Keep record handling distinct from EOF/child exit and preserve cancellation. | Confirmed control flow; no observed cloudflared record of that size. |

The ten-port discovery range is also a design choice. A regular browser needs a
rendezvous, but a launched page already knows its App port. Removing the range
without an independent-browser entry would be incomplete. No port-exhaustion
frequency was measured. This overlaps the existing discovery family and is not
counted as a new finding.

Reviewed: launcher state reads, selected and unknown discovery, site grants,
normal and pinned popup ownership, tunnel acquisition/supervision, LAN address
selection and HTTPS binding. Window dimensions are initial presentation choices,
not admission gates. Exact-origin approval and startup preferences have distinct
jobs. Platform permission prompts, runtime geometry and live TLS onboarding were
not exercised in this audit.

## Network helpers and site transit

| Finding | Actual path and consequence | Smallest candidate correction | Evidence boundary |
| --- | --- | --- | --- |
| N1: DNS alternatives disappear before transport attempts | `peer/discovery.rs` and `peer/turn.rs` retain only the first address of each family. A second address of the same hostname/family cannot take over a failed first address. | Retain distinct resolved alternatives until success or exhaustion. TURN success is allocation, not merely opening its transport. Multiple addresses of one authority must not count as independent NAT observations. | Source-confirmed restriction; no injected resolver/runtime failure control yet. |
| N2: TURN permission accounting follows historical socket addresses | `peer/turn.rs::send` retains addresses in `peers`; permission errors/timeouts remove pending work but not those entries. New destinations eventually hit 128 historical entries. The vendored relay also keys permission by `SocketAddr`, while permission is IP-scoped and channels are port-specific. | Align permission identity and retirement across SDK and adapter, retaining the port on each datagram/channel. | Source trace and RFC 8656 §9; no production exhaustion frequency measured. |
| N3: NAT64 truncation can discard a distinct translation path | DNS processing takes sixteen IPv6 answers; `Nat64Bootstrap` retains eight prefixes, then pending originals and generated aliases share 128 slots. Result order can determine which prefix is tried. | Deduplicate actual prefixes and endpoints and leave connection admission with ICE. | Code-defined outcome; no field network with nine prefixes tested. |

References: [RFC 8305](https://www.rfc-editor.org/rfc/rfc8305#section-5),
[RFC 8656](https://www.rfc-editor.org/rfc/rfc8656#section-9),
[RFC 7050](https://www.rfc-editor.org/rfc/rfc7050).

Reviewed: preparation ownership without its capacity rule, one-sided prediction,
NAT64, gateway mapping, TURN allocation/permission/stream I/O and site-transit
registration/retirement. Gateway probing affects the SDK's protocol selection,
so it is not dead telemetry. TURN's 8192-byte read scratch does not cap frames:
its decoder accumulates partial reads. Existing preparation numbers, candidate
queues and TURN queue/deadline families overlap the known ledger and are not
new findings here. No public-network, macOS or throughput experiment was run.

## Media and voice

| Finding | Actual path and consequence | Smallest candidate correction | Evidence boundary |
| --- | --- | --- | --- |
| M1: OBS stop has two consumers of one completion | App `external_ends` already owns each accepted input's ended future. HTTP DELETE adds another wait in `external_deletes`, plus deleting state, just to acknowledge the same terminal event. | Attach the optional DELETE responder to the existing terminal owner. Preserve committing-path handling, repeated DELETE behavior and reply-on-actual-end. | Source review; no code change or OBS runtime control in this audit. |
| M2: a one-frame preview requests a live FPS ceiling | `loadCameraPreviews` uses `cameraCaptureConstraints` with both ideal and maximum 15 fps. Preview needs one usable frame; this maximum can exclude a format available to normal capture. | Keep preview dimensions and an ideal rate without a hard admission ceiling. Preserve device release and cancellation. | Constraint semantics; no affected physical camera measured. |
| M3: PTT release has an additional transmission tail | `voiceGateUntil` passes newly captured PCM for about 200 ms after key-up, then applies the 10 ms ramp. It also applies after focus-loss release. This is not draining previously captured samples. | Decide whether that post-release speech is intended. Distinguish held-key gating and click smoothing from voice-activation hangover. | Confirmed audio-thread calculation. Speech benefit and acoustic effect unmeasured; the existing comment gives intent but not comparative evidence. |

Reviewed: layered sender capabilities and encodings, Browser screen/camera
selection, OBS termination, microphone gate/talk modes, per-session voice
playback deduplication and enhanced suppression ownership. The bundled model's
48 kHz/480-sample format has SDK provenance. The worklet alignment is mathematical;
unused vendor accessors do not justify editing a dependency. Current device
selection, encoder execution and other known codec restrictions were excluded.
No devices, microphones, OBS sessions or live rooms were used.

## Comparison status

These are nine findings for comparison, with three different evidence levels:
direct lifecycle/data-flow findings, untested interoperability consequences and
a product-policy question. They are not nine confirmed production incidents.
No changes were made to these findings' mechanisms during the independent review.
