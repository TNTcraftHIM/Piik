# Reader and admission controls

Experimental fixtures based on `602404631`. Production code is unchanged.

## File window

`tools/evidence/r006b/compare.mjs` runs the actual generated `FileDelivery` WASM
with Blob reads and controlled delivery/write clocks. It checks completed file
digests and counts reserved bytes until their write acknowledgement, including
completed ranges that are waiting for earlier writes.

Run the three source variants separately with the matching generated package:

```sh
node tools/evidence/r006b/compare.mjs /path/to/pkg 64 64 WASM_SHA256
node tools/evidence/r006b/compare.mjs /path/to/contiguous-pkg 256 256 WASM_SHA256
node tools/evidence/r006b/compare.mjs /path/to/window-pkg 64 256 WASM_SHA256
```

The first control passed seven scenarios and ten file digests on the baseline.
The other two require the proposed implementations. The clock models adapter
latency; it does not measure RTC congestion or OPFS throughput.

## Unknown source timeline

[The R018 control](../lab/r018/README.md) uses the real media adapter and playback
controller with synthetic media elements, a failed request and two HLS windows.
Baseline refuses the unknown creator before publication. Removing only that
refusal in test memory makes the viewer six seconds ahead without a player error.
It is a timeline regression control, not a Safari or live-website measurement.
