# R018 opaque URL control

From the repository root at `602404631ad2b4a82cc7b3862917de92ddbebba5`, with its Node dependencies installed, run both commands.

```sh
npm exec -- vitest run --config lab/r018/vitest.config.ts --mode baseline
npm exec -- vitest run --config lab/r018/vitest.config.ts --mode candidate
```

The baseline prints `baseline: creator refused before publication`. The candidate prints `candidate: viewer moved from local 2 to 8; 6 s ahead of host, no player error`. Both commands exit 0 when they reproduce these outcomes. Candidate mode removes exactly one creator guard in Vitest's in-memory transform.

The fixture runs the repository's HTMLVideoMedia, WatchPlayer and WatchHlsTimeline. The element, denied fetch and HLS window metadata are synthetic. With the two local time origins from the existing HLS timeline test, local 8 on the host and local 2 on the viewer identify the same program point. The incorrectly admitted media anchor seeks to local 8 on the viewer. This measures the controller's response to those inputs. Browser decoding, real HLS playback and room signaling are outside this fixture.
