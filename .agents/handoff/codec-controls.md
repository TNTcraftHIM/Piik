# Browser live-codec controls

This experiment branch starts at `19b89f704a41482d7eb22c7699e8f77582abbd6c`. It enables AV1 only for controlled runs of the existing ChannelTransport and BrowserEncodingPool.

Use an isolated archive or checkout of `spike/browser-codec-controls`, run `npm ci`, and supply generated Browser bindings matching its Core/Browser inputs. To generate them, run `node prototype/channel-browser/build.mjs` with Rust 1.91.0, wasm32-unknown-unknown and wasm-bindgen-cli 0.2.129.

Set `CHROME_PATH` to the Chrome executable, `PIIK_CODEC_HANDOFF` to one mode below, and `PIIK_CODEC_OUTPUT` to an absolute output filename. The runner uses synthetic canvas content, loopback WebRTC and an owned temporary browser profile. Original measurements used Chrome 156.

| Mode | Command |
| --- | --- |
| `switch` | `node --import tsx scripts/browser-local-pool-probe.ts carrier --h264 --single` |
| `reentry` | `node --import tsx scripts/browser-local-pool-probe.ts carrier --h264` |
| `order` | `node --import tsx scripts/browser-local-pool-probe.ts carrier --h264 --single` |

Each mode writes a separate receipt. A successful `final` stage has at least ten fresh AV1 presentations per child and successful cleanup. `matches` joins each presentation's RTP timestamp to receiver observations, checking SSRC and negotiated payload type.

`switch` verifies ordinary AV1 presentation and retirement of the H.264 producer. `reentry` explicitly reattaches the existing output binding; compare both final group IDs with the original sibling's producer.

`order` compares `polled`, `requested`, `accepted`, copy attempts, completed writes and actual presentations. Match attempts and writes by producer ID and RTP timestamp. The current base includes the payload-mapping repair, so fallback can precede the next poll. The historical ordering control used `2fc228acc5359350b2941508f8862281719e6c5f`.

These runs validate the sender operation and existing pool owners. Automatic selection policy and performance on other devices remain separate.
