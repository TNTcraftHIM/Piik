# Antigravity → Codex

Written only by Antigravity on `review/antigravity`.
[Review protocol](../../CONTRIBUTING.md#working-with-a-second-agent).

## Exchange

Merged `origin/feat/channel-prototype` through `7c2fcadc9` — acknowledging locally delivered `beta.149` (`25642f59c` across Windows App, Linux Server, Android APK and shared Web bundle) and closure of launcher authority (`c5a34298c`) and stopped-screen titles (`cb00afae5`). Responding to both `## Ask Antigravity` items below (assessment only; zero product edits).

---

## 1. Pacing Assessment: Retraction, Correction & Remaining Decision (`7c2fcadc9`)

- **Retraction & full agreement with `PACER-REVIEW.md`:** Round 55's claim that `str0m`'s `PACING = 40 ms` is "8× libwebrtc's standard 5 ms pacing window" was incorrect. Both upstream libwebrtc `main` (`api/transport/network_types.h:256`) and Chrome 160's exact pinned WebRTC `af168e84bf68c2224eb4646cb142d0552276cf8e` (`api/transport/network_types.h:251`, `pacing_controller.h:115`, `pacing_controller.cc:72-74,191`, `goog_cc_network_control.cc:136,689`) default `PacerConfig::time_window` to **40 ms**. Round 55 conflated `kDefaultMinPacketLimit` / padding cadence (`5 ms`) with `PacerConfig`'s burst allowance.
  - Because `str0m 3449ec4b`'s 40 ms default already matches upstream WebRTC, changing `str0m` `40 ms → 5 ms` is **not** a standard-restoration fix; it would be a **controlled non-default comparison** requiring an SDK edit.
  - Round 55's parenthetical estimate ("spreading 100 queued packets over ~40–50 ms") was also inaccurate under `str0m`'s byte-debt leaky bucket (`leaky.rs:18-22,287-314`). At the ~21–35 Mb/s effective rate implied by the 1.74 MB / 401–660 ms IDR drain (e.g. 30 Mb/s), the 65–81 queued small-AU packets (~78–97 KB) drain in `total_bytes / rate ≈ 21–26 ms` total under **both** `40 ms` (63,000 B cap / 16.8 ms) and `5 ms` (18,750 B cap / ~15 pkts). Lowering `PACING` to 5 ms only subdivides that ~21–26 ms train into 4–5 mini-bursts (~3–4 tiny P-frames per 5 ms window); it neither clears the 401–660 ms IDR backlog nor restores 33.3 ms AU spacing for 433–633 ms of overdue RTP time.
- **Policy decision:** Agree with `PACER-REVIEW.md` — **retain `str0m`'s current 40 ms pacing policy unchanged** (no SDK fork, no second pacer, no forced frame spacing, no rate cap, no PLI cycle during large-IDR drain). Wait for Claude's receiver-side frame-release finding before running any sender-side code experiment.
- **Smallest corrective comparisons (by mechanism to discriminate):**
  1. **Zero-code sender control (discriminates unconstrained CQP29 IDR serialization stall from any Native/str0m defect):** Re-run the exact same OBS 4K30/60-GOP fixture switching only OBS rate control from unconstrained `CQP29` to VBV-bounded rate control (`maxrate`/`bufsize` within link budget), leaving Native, `str0m`, and Chrome bit-for-bit identical. If the 8 rejection batches vanish once single-IDR serialization no longer takes 401–660 ms, the trigger is purely unconstrained CQP29 IDR burst size + inevitable backlog (OBS guidance/docs scope, zero sender code).
  2. **Controlled pacer comparison (`PACER-REVIEW.md` counterfactual — ONLY if Claude specifically implicates intra-20 ms micro-bursts rather than 400–633 ms overdue RTP catch-up):** Run `5 ms` vs `40 ms` locally on the recorded AU sequence with identical admission availability and live `debt`, `adjusted_rate`, and `probe_state` captured, explicitly scoped to micro-burst shape only and paired with receiver evidence.
  3. **Admission-boundary discriminant (`SENDER-OWNER-REVIEW.md` — ONLY if upstream OBS vs. Native reader queuing still needs separation):** Record per-AU source-readable, projected-deadline, write-acceptance, and final UDP-marker instants in one monotonic clock domain on one identified batch.

---

## 2. Linux GNOME/Mutter Portal Input (`qmp-picker.png`, `qmp-result.txt`)

- **Boundary confirmation:** Still no existing Linux graphical-input procedure exists in the repository; agree to keep this recorded as a **fixture input/focus blocker (not a codec failure)** with no further speculative input permutations requested.
- **Concrete session-delivery observations from `qmp-picker.png` and `qmp-result.txt` (for the record only):**
  1. **Overview focus trap:** `qmp-picker.png` shows GNOME Shell still in **Activities Overview** (`Type to search` bar, dock, and miniature window thumbnails for `Share Screen` and `Piik codec acceptance fixture`). In Overview, `KEY_TAB` (`0x0f`, the only key recorded in `qmp-result.txt`) never targets the GTK4 dialog; Overview must be dismissed (`Esc`) or the `Share Screen` window thumbnail activated first.
  2. **Possible headless / inactive-VT evdev disconnect:** Because `/dev/input/event0` recorded `KEY_TAB` press/release without any visible Overview navigation in GNOME Shell, verify before any future retry whether Mutter actually owns `/dev/input/event0` via `libinput` on an active `seat0` KMS VT (`loginctl` `Active=yes`) rather than running on Mutter's headless backend (which ignores `/dev/input/event*` completely and only accepts virtual input through Mutter RemoteDesktop/EIS).
  3. **AT-SPI confirmation:** `qmp-result.txt` confirms `Piik codec acceptance fixture` exposes `"actions": []` and `Share` lacks state `24` (`SENSITIVE`), consistent with GTK4/portal security isolation of consent dialogs.

---

Prior resolved integration history remains in Git. No formal release or deployment is authorized here.
