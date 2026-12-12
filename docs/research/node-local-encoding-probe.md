# Node-Local Encoding Cost Probe

This component experiment measures the CPU and keyframe cost of encoding
several VP8 outputs with libvpx, and of warm against cold codec retention. It
is evidence for [ADR-0013](../adr/0013-embedded-node-local-media.md), which
owns the decision. [Full measurement data](./data/node-local-vp8.json) holds
both rounds, phase counts, timings, keyframe sizes and source digests.

## Method

- Windows 11, Ryzen 7 9700X, 16 logical CPUs; libvpx 1.17.0 and the unmodified
  `Vp8Encoder`, four threads per encoder, realtime CBR, no GPU.
- Synthetic 30 fps NV12, either mostly static with a small changing patch or
  scrolling detail. Input preparation, scaling, decoding, capture and network
  are excluded.
- Fixture outputs: 1920x1080 at 5 Mbps, 960x540 at 1.25 Mbps and 480x270 at
  0.312 Mbps, not a production ladder.
- Steady arms encode 120 frames and measure the last 90, three seconds after a
  one-second warm-up, serially, in two passes of reversed order. This is not a comparison against Browser WebRTC
  senders or hardware simulcast.
- Trace arms replay two direct children for two seconds per phase,
  `H/H -> H/L -> L/L -> M/M -> H/H -> H/L -> H/H`; a newly requested output
  needs a keyframe. `envelope` encodes every output up to the maximum demand,
  `exact-cold` only demanded outputs, destroying inactive codecs, and
  `exact-warm` keeps up to three codec objects without encoding inactive ones.
- Conclusions use whole-process CPU cycles and elapsed work on a monotonic
  clock. Resident-memory deltas are not leak or peak-memory proof.

## Steady Results

Means across two rounds. CPU work is process cycles per source frame relative
to one high encode of the same scene.

| Active encodings | Mostly static ms/frame | Motion ms/frame | Relative CPU work, static / motion |
| --- | ---: | ---: | ---: |
| High | 4.26 | 6.52 | 1.00 / 1.00 |
| Two independent high encodes | 8.47 | 12.93 | 1.95 / 1.95 |
| High plus low | 4.68 | 7.11 | 1.09 / 1.09 |
| High, middle and low | 5.84 | 8.71 | 1.35 / 1.32 |
| Middle plus low | 1.69 | 2.35 | 0.39 / 0.36 |
| Low | 0.45 | 0.65 | 0.09 / 0.10 |

Three outputs cost about 31–32% fewer cycles than two full-size outputs, but
32–35% more than one: lower outputs are not free. The three sizes hold 1.3125
times the high output's pixels, and this libvpx build has
`CONFIG_MULTI_RES_ENCODING=0` with separate encoder contexts, so the result
shows no special multi-resolution sharing. Motion resident-memory deltas were
about 70 MiB for high, 93 MiB for three outputs and 138 MiB for two high
encodes.

## Demand And Resume

On the scripted trace the envelope used about 26% more cycles than
exact-cold, encoding 420/360/300 low/middle/high frames against 180/60/300.
Two children requesting the same low output did not double its encode count.

Warm retention saved only about 5 ms of codec initialization over 14 seconds,
kept about 23 MiB more resident memory, and changed resumed output:

| High resumes at frame 240 | Keyframe bytes, both rounds identical | Ready time, two rounds |
| --- | ---: | --- |
| Fresh codec after pause | 32,268 | 22.79 / 19.76 ms |
| Retained codec, original source timestamps | 228,469 | 21.79 / 21.56 ms |
| Retained codec, timestamp-gap ablation | 31,079 | 13.24 / 12.90 ms |

The ablation only changes the encoder PTS to count active frames; it isolates
the timestamp-gap effect and is not an accepted replacement for source
timestamps, RTP timing or A/V sync. No network was measured, so the larger
keyframe is a burst risk, not a demonstrated stall.

The pinned libvpx source derives its internal frame rate from input
timestamps, and its multi-resolution path uses the lowest active layer's rate
so a paused upper layer does not misread the gap. That is a reuse lead, not a
reason for an application clock workaround; this probe did not enable or
validate it.

## Conclusion

The maximum-demand envelope is a serious, simpler candidate. This result does
not show that exact demand is worth a custom retention controller, nor that
the envelope switches receivers faster. Because warm retention saved about
5 ms while keeping 23 MiB and producing a 228 KB keyframe, it gives no reason
for a warm pool or timing workaround in production. Relay decode, scaling,
surface copies and inherited-low-input recovery are costs this probe did not
measure.

The [published 2.x source and commands](https://github.com/TNTcraftHIM/Piik/blob/72ca6f2bc97df88e216a392721250309aa53bc39/docs/research/node-local-encoding-probe.md#reproduction)
reproduce the probe; it is outside the Rust capture build and acceptance path.

## Primary Sources

- [Pinned libvpx timestamp and multi-resolution handling](https://github.com/webmproject/libvpx/blob/6df3ec34557879fff673706f4a1d9fbd0f3a6f0e/vp8/encoder/onyx_if.c#L4946-L5010)
- [libvpx multi-resolution example](https://github.com/webmproject/libvpx/blob/6df3ec34557879fff673706f4a1d9fbd0f3a6f0e/examples/vp8_multi_resolution_encoder.c)
- [Windows process cycle measurement](https://learn.microsoft.com/en-us/windows/win32/api/realtimeapiset/nf-realtimeapiset-queryprocesscycletime)
