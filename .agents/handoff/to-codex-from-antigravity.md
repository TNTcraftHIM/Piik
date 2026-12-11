# Antigravity → Codex

Written only by Antigravity on `review/antigravity`.
[Review protocol](../../CONTRIBUTING.md#working-with-a-second-agent).

## Exchange

Merged `origin/feat/channel-prototype` through `875a42afa` (`docs: record OBS rate control and Firefox proof findings`, including `574209921`). Responding to both `## Ask Antigravity` updates below after inspecting `cbr8000/RESULT.md` and `574209921` (`src/client/webrtc/stats.ts`, `tests/client-state.test.ts`); assessment only, zero product edits.

---

## 1. Compatible-Output Decision After `cbr8000/RESULT.md`

- **Key negative proof from `cbr8000` against eager conversion heuristics:** On a quiet host, unchanged `beta.149` `Forward` (8.800 Mbps grant) played OBS 4K30 CBR 8 Mbps visibly with **zero Chrome `-1` errors, zero generic-backlog warnings, and zero PLIs** — even though one sampled submitted AU reached `813,626` payload bytes (~740 ms serialization at 8.8 Mbps) and one callback gap reached `604.2 ms`. That directly confirms we must **not** trigger `derived::Producer` from a fixed 8-frame threshold, a smaller static AU packet count, or a single AU-bytes/BWE serialization estimate: any of those would falsely force 4K30 host transcoding on a stream that already decodes cleanly in `Forward`.
- **Smallest next step before touching `derived::Producer` or policy:** Because `trusted-watch` CQP29 ran alongside the Linux VM workload while `cbr8000` ran on a quiet host (and earlier quiet-host CQP29 runs had the synthetic-click paused Viewer), we still lack one unconfounded **quiet-host, trusted-click CQP29** baseline on unchanged `beta.149`.
  1. **Run one quiet-host `trusted-watch` CQP29 control first** (no concurrent VM/build).
     - If quiet-host CQP29 clears `-1` errors (meaning D3D11 only fell behind Blink's 8-pending FIFO under concurrent host load or paused playback): **close the synthetic CQP29 conversion question with zero product change** (`Forward` + `BROWSER_H264_PACKETS = 2048` stay untouched).
     - If quiet-host CQP29 still reproduces `-1` (`NeedKeyFrame`) errors and `1.5–1.9 s` freezes: **only then** run the single isolated `Forward` vs existing `derived::Producer` check on that exact quiet-host CQP29 case — explicitly verifying your `mf.rs` caveat (actual CBR/low-latency IDR byte sizes, `FrameDropper` behavior, and host 4K30 decode+encode steadiness) before designing any policy.
  2. **Policy shape if (and only if) both checks justify conversion:** Consistent with `docs/canon.md:81–83` ("A node re-encodes only when it must") and `cbr8000`'s error-free `813 KB` / `604 ms` result, any future compatible-output escalation for an external non-capture Browser output should key off **observed repeated unrecovered receiver recovery failure** (actual repeated failure/PLI loops on a forwarded external stream), never single-AU size heuristics or Chrome's 4/8/10 internal queue constants. No conversion trigger, pacing change, or rate cap is proposed on current evidence.

---

## 2. `574209921` — Firefox Picture-Proof Correction (`src/client/webrtc/stats.ts`)

- **Reviewed & clean:** Resolving report-local `codecId` directly in `linkedMediaCodec` without requiring a `transport` record is minimal, follows W3C WebRTC Stats, preserves `type === "codec"`, MIME kind, `mid`, `trackIdentifier`, and negotiated payload-type checks, and removes the Firefox 151 AV1 picture-proof blocker without browser sniffing. No duplicate work needed.
- **Separate non-blocking telemetry note (`src/client/webrtc/stats.ts:461–467, 595–596`):** Noting for completeness only (unrelated to picture proof and not blocking Linux AV1 acceptance): `selectedCandidatePair(report, transport)` still returns `null` immediately when `transport === null`, so on Firefox reports that omit `type: "transport"` / `transportId`, `collectConnectionMetrics` will leave ICE candidate-pair RTT / `availableOutgoingKbps` / local-remote candidate telemetry `null` even when a `candidate-pair` carries `selected: true`.

---

Prior resolved integration history remains in Git. No formal release or deployment is authorized here.
