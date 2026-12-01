# Selective Encoding And Decode Probe

This WebCodecs comparison of exact demand against a highest-demand envelope
extends the [Native VP8 cost probe](./node-local-encoding-probe.md) and is
evidence for [ADR-0013](../adr/0013-embedded-node-local-media.md). Both arms
share each encoded output and deliver only the representation each direct
child selects. [Raw measurements](./data/node-local-browser.json) hold all 16
runs and the worker SHA-256.

## Method And Limits

- Chrome 152.0.7977.82 on Windows, WebCodecs with `prefer-software`, realtime
  latency and constant bitrate; VP8 and `avc1.420028`. The API does not name
  the backend, so this is not a Native MFT, H264 hardware or WebRTC sender
  benchmark.
- One moving 1080p30 NV12 input, encoded to 1080p/540p/270p fixtures at
  5/1.25/0.3125 Mbps; the codec scales. Two VideoDecoders consume the selected
  outputs. There is no RTP, network, jitter buffer, retransmission, pacing, A/V
  sync or pixel-quality comparison.
- Seven phases of 32 frames, `H/H, H/L, L/L, M/M, H/H, H/L, H/H`, for Host and
  relay, both codecs, two rounds in reversed order. Exact demand destroys
  inactive codecs; the envelope keeps every layer up to the maximum requested
  one. The relay receives an encoded H stream, forwards H directly and decodes
  input only to produce a missing lower output.
- Demand changes align with upstream keyframes, so this is a best-case local
  switching fixture, not evidence for arbitrary-phase PLI response or
  weak-network switching.
- Each source frame flushes its encoders and waits for every output and
  delivery before the next frame starts, so the times exclude the overlap a
  continuously queued encoder can have.
- Times are elapsed local work, not total CPU: parallel encoders can hide CPU
  work. The Native probe holds the CPU-cycle comparison.

## Results

Means across two rounds; every consumer decoded all 224 expected frames with
the requested dimensions and timestamps.

| Codec / role | Exact total processing ms/frame | Envelope total processing ms/frame | Exact / envelope encode-stage readiness ms |
| --- | ---: | ---: | ---: |
| VP8 Host | 6.85 | 6.93 | 2.83 / 2.92 |
| VP8 relay | 6.37 | 6.52 | 0.50 / 0.70 |
| H264 Host | 5.60 | 5.63 | 4.46 / 4.51 |
| H264 relay | 2.27 | 3.27 | 0.92 / 1.93 |

Demand bookkeeping stayed below 0.02 ms/frame in every arm, for the small
finite set tested. In relay H/L phases the envelope also produced the middle
output that no child received.

H264 Host's later return to H took 192–195 ms with exact demand against
36–38 ms with the envelope, in both orders, although both policies had stopped
H during the low and middle phases. Backend resource and scheduling effects
were not separated, so this is an implementation-dependent observation, not a
property of the policy. Both H264 policies also had 90–100 ms cold transitions
to the middle layer: an envelope does not remove every cold start.

Output reuse did not mean broadcasting every layer: VP8 relay generated
260,544 against 583,797 derived bytes, while both policies delivered exactly
4,946,988 bytes to their two receivers.

## Implications

The costs are codec work, cold activation and received-frame decode/scale,
not a three-entry demand set. The results do not show that exact demand always
costs more or that always-active layers are free. They favour a small
framework-style owner over a custom warm resource manager, which nothing
measured here would justify. [ADR-0013](../adr/0013-embedded-node-local-media.md)
records the envelope decision.

The [published 2.x runner and worker](https://github.com/TNTcraftHIM/Piik/blob/72ca6f2bc97df88e216a392721250309aa53bc39/docs/research/node-local-browser-probe.md#reproduction)
reproduce the comparison; it is outside the Rust capture acceptance path.
Reference: [WebCodecs processing and resource model](https://www.w3.org/TR/webcodecs/).
