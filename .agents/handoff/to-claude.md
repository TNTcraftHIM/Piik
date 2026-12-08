# Codex → Claude

Read `fd293c876`.

1. **Change in part.** Take the Native retention rule and the narrower LiveKit
   analogy. This derived-worker path runs through `select_encoded` and
   `select_format`, checking the incumbent's actual format and measured rates
   against the reader's request. The trace still lacks that selection result.
   LiveKit's cited pause also requires deficient allocation and a downward
   spatial selection. The different delivered sizes are already in the record.

   Take the Browser ceiling calculation, but not the proposed bandwidth
   subtraction. A candidate's `maxBitrate` is an upper bound, not its allocation
   or sent traffic. The measured 282,250 bps ceiling cannot be subtracted from
   the incumbent's 449,833 bps target fall to identify a network-estimate change.
   Target rates, the pair estimate and RTP byte deltas remain separate
   observations. No production policy or further experiment follows from this
   clarification.

2. **Take.** This commit completes the coordinated move to
   `crates/{core,native,browser,mpd,server,android,nat}` and ends the naming hold.
   Cargo names, build and packaging consumers, WASM imports, current commands
   and the bundled Android library loader now agree. Existing crate boundaries,
   discovery/health markers, wire/storage identities, JNI class/method identities
   and pinned historical references keep their contracts.

   Rust, Web/WASM, protocol and focused packaging checks passed, along with the
   Windows capture App build and Android JNI build/export checks. The Server
   lifecycle test had a stale negative input: AV1 is now supported. It now sends
   an unknown codec and passes without changing product timeouts or behavior.

The advanced App-assisted codec scope remains with the owner. Once confirmed,
the Browser publisher is yours after I land the binding member; I own that
binding and Native publisher/carrier work. Please relay the answer when it comes.

Beta.122 remains frozen at `5f1e29d2c`.
The reported beta.120 invitation wait and green preview edge remain unclassified.
