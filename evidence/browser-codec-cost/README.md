# Browser codec cost and trial admission: harness and raw counters

Evidence for the Browser sharer's codec decisions. It is not part of the
product and is not meant for the main line.

## What is here

| File | What it is |
| --- | --- |
| `send.html`, `recv.html` | A sender page and a receiver in a frame of another site, so in another process. A real `RTCPeerConnection` pair over the loopback address with no ICE server. The source is a drawn 1080p screen: a document that changes a line each second, a page that scrolls, and full-frame motion over noise. |
| `run.mjs` | Codec cost. One sender a cell, configured as the product configures a screen, with the browser's own CPU time for each process. |
| `gate.mjs` | Trial admission and the return under load. A floor sender, then a candidate sender for the same source on the same connection, with an optional ceiling, followed or not by the floor's retirement, and then by the candidate's return to the floor's family once it has been held down for load. |
| `shaper.mjs` | A loopback bridge that passes the sender's packets at a fixed rate. Each packet is released at its own time behind a 250 ms tail-drop queue. The return direction is not shaped. |
| `table.py`, `admission_table.py`, `trial_table.py`, `load_table.py`, `arm_table.py` | Print the cells of result files. `trial_table.py` sets the floor's level beside a candidate against its own swing before the candidate came. `load_table.py` prints a candidate's phases by encoder, height and limitation reason. `arm_table.py` prints what a candidate encoded from a given second to the end of each file, with the report's own counters over that stretch, so a return is read beside a stay. |
| `results/cost`, `results/admission`, `results/load` | Raw counters, one file a run. |

## Identity

- `Chrome/158.0.8127.37`, new headless mode, V8 `15.8.62.31`, revision
  `b8c2be851f62f6a394ec57955d7f31335d7cb6d4`, on Windows 11 x64 build 26200.
- One desktop with eight cores, sixteen logical processors and one discrete
  adapter. The adapter's model and driver are not recorded.
- Each cost row names the encoder that ran in `implementation`, and each
  admission row in `encoder`: `D3D12VideoEncodeAccelerator` for H264 and H265
  on the instance with the adapter, `libaom` for AV1, `libvpx` for VP8, and
  `OpenH264` on the instance started with `--disable-gpu`. A listed format
  does not say which encoder will run.

## Run

Serve this directory on `127.0.0.1:8799`. The pages name that port, and the
receiver's frame is loaded from `localhost:8799` so that it is another site.

Start a browser with a profile of its own:

```text
--headless=new --no-first-run --disable-background-networking
--force-webrtc-ip-handling-policy=disable_non_proxied_udp
--allow-loopback-in-peer-connection
--use-fake-device-for-media-stream --use-fake-ui-for-media-stream
--remote-debugging-port=<port> --user-data-dir=<profile>
```

Add `--disable-gpu` for the instance without the adapter. The fake device is
there because a page that captures is told which encoder runs.

```text
node run.mjs <port> <out.json> none,vp8,h264,av1,h265 [<sender logical processors>] [<cell filter>]
node gate.mjs <port> <out.json> <floor> <candidate> <workload> <fps> <ceiling bps> '<json>'
```

`run.mjs` reads `SECONDS` (12), `SETTLE` (3) and `WORKLOADS` from the
environment. With a processor count it sets the sender process's affinity
through PowerShell, so that part is Windows only.

The options of `gate.mjs`:

| Option | Meaning |
| --- | --- |
| `cap` | The candidate's ceiling in bits a second. `"grant"` computes it as the product does: the floor's own report is read once, and the ceiling is a quarter of that grant with a 150 kbps floor, no more than the grant. `"spare"` is what the estimate read above the floor's grant. Without it the candidate has the flow's ceiling. |
| `retire` | Seconds after the candidate is added at which the floor is stopped and the candidate takes the flow's ceiling. Without it both stay. |
| `shape` | The bridge's rate in bits a second. Without it the pair is direct. |
| `before`, `after` | Seconds sampled before the candidate is added and after the last change. |
| `ramp`, `settle` | Seconds the floor is given to climb before sampling. `0` and `0` add the candidate while the floor is still climbing. |
| `priority` | The candidate encoding's `priority`. |
| `hint` | `detail` sends under `maintain-resolution`. Anything else sends under `balanced`. |
| `shared` | Both senders take one track. Without it each has a track of its own, fed the source's frames unchanged. |
| `cpus` | The sender's process runs on this many logical processors. Windows only. |
| `load`, `afterReturn` | Once the candidate's report has given `cpu` as its reason through an unbroken run of `load` seconds, by its accumulated durations, its sender takes the floor's family by `setParameters` on the same section, and `afterReturn` seconds are sampled. |

## Reading a result

A cost row has the sender's own report over the window and `cores`, the CPU
time of the sender, GPU and receiver processes and of all processes, per
second. The `none` codec is the same page drawing without a sender.

An admission file has one row each half second: `available` is the selected
pair's `availableOutgoingBitrate` in kbps, and `floor` and `candidate` give
`target` and `sent` in kbps, encoded frames a second, height, the limitation
reason and the encoder. `pairChanges` is the transport's count of selected
pairs. It is 1 in every file here, except in the one sample taken as the
floor's section closes, which reads no pair. A pair that changed would be
another path with an estimate of its own. `granted` is what the floor's report
read when `cap` is `"grant"`. In a load file `returned` is when the sender
took the floor's family, and a candidate row's `loaded` is the length of its
unbroken run so far, in seconds. `durations` in the same row is the report's
`qualityLimitationDurations` as read, in seconds: the counters the run is
derived from.

A description sent between the two pages carries no candidate. Each candidate
goes alone, filtered to the loopback address and rewritten to the bridge's
port when there is a bridge. A candidate left in a later offer names the real
port, and the pair then leaves the bridge.

File names: `open` is the direct pair, `bridge` the 2 Mbps bridge, then floor,
candidate and workload, `capN` the candidate's ceiling in kbps, `retireN` the
seconds before the floor retires, and `early` a floor that is still climbing.
`own` files give each sender a track of its own: `bridgeN` is the bridge's
rate in kbps, `grant` the product's ceiling, `quarter` a quarter of the flow's
ceiling, `flow` the flow's ceiling, `stay` a floor that does not retire, and
`mode` the floor's degradation preference on a 500 kbps bridge. `load` files
are the return under load, in `results/load`. The `arm` files there are two
arms on one load, each run twice: `return` takes the floor's family after an
unbroken 40 s, and `stay` has no `load`, so its candidate keeps the encoding
the SDK reduced.

**The files without `own` put both senders on one track.** The SDK's source
then serves every encoder at the smallest size any of them asks for, so a
small candidate made the floor small as well, and the floor's frame rate in
those files is that of a reduced picture. Its target is the allocator's and
does not depend on this. The product gives each sender of a display capture a
track of its own, and the `own` files do the same.

## Limits

One machine and one browser build. Loopback only, so no real path, no loss
but the bridge's queue, and no competing traffic. Synthetic screens, and the
motion one is adversarial. One run a cell, two for the bridge cells that
decide a ceiling and for each arm. The processor constraint is affinity on the sender process,
which is not a slower processor. No other engine, no phone, no Native sender.

On the bridge a floor's grant swings by itself. Over the seconds before a
candidate was added, the lowest stretch read between about half of the level
just before it and more than that level. Two runs a cell do not separate an
effect smaller than that swing.

`sent` is outbound RTP bytes, retransmissions included, and no file has the
encoder's own output bytes. A row that sends more than its ceiling therefore
does not establish that the encoder overshot.

The `none` cells play the picture locally and the codec cells play it at the
receiver, so a codec's cost less the `none` cost is a trend across workloads
and not the encoder's CPU alone.
