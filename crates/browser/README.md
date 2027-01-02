# Browser room adapter

The [shared Rust core](../core/README.md) `RoomHost` owns room commands, authorized views and history operations. IndexedDB supplies
transactional storage; shared Rust prepares confirmations and history pages.
The caller supplies authenticated domain member facts, without a credential database,
and delivers its returned projection/reply after commit. Vite resolves this adapter
into the 3.0 frontend bundle; regular 2.x builds do not require generated WASM.
Chat and history reach the room host over the authenticated domain connection
and use that same serialized storage turn. The shared Rust core verifies their
origin and current room authority before execution; reading does not wait for P2P.

The page starts loading the participant WASM (`piik_browser`) while joining
the channel. It verifies conversations, hashes attachments and runs the shared
file-range engine. Browser adapters supply readable Files, temporary OPFS sinks
and existing peer DataChannels.

Listing saved rooms in IndexedDB requires no writer download. Creating or
reopening a browser-hosted room loads `piik_writer` for room policy, commands
and history. Backup processing uses both modules to validate the archive and
verify files. [Download recovery](../../docs/standards/engineering.md#operation-timeouts)
keeps visitor access available if the writer fails to load.

[Runtime initialization](src/runtime.ts) shares one in-flight download per
module and checks its required export before binding. Each wasm-bindgen
instance owns its memory. Keep generated objects with the binding that created
them.

The current room binding also owns writes to the room store. Claiming it reloads
policy in the same IndexedDB transaction; old pages cannot overwrite a successor.
Concurrent takeover rejects the conflicting instance. Reconnect opens the saved
room again rather than letting that instance reclaim it. This uses IndexedDB's
[transaction scheduling](https://w3c.github.io/IndexedDB/#transaction-scheduling),
without holding a page-wide lock or adding a separate lease service.

Requires the repository's Rust/Node environment, `wasm32-unknown-unknown`,
`wasm-bindgen` CLI **0.2.129**, and a browser available to `agent-browser`.
Set `AGENT_BROWSER_EXECUTABLE_PATH` to use an installed Chrome executable.
Set `WASM_BINDGEN` to the CLI path if it is outside `PATH`. From the repository root:

```powershell
node crates/browser/build.mjs
npx tsc -p crates/browser/tsconfig.json
node crates/browser/check.mjs
```

To build the standalone frontend, install cargo-about 0.9.3 and both sets of
[npm dependencies](../../docs/README.md#run-from-source). The shared build
entry point generates both adapters, Web/WASM notices, Vite bundle and user guide.
The [adapter build](build.mjs) keeps the default and `writer` feature builds in
separate Cargo target directories and writes both sets of bindings to `pkg/`.

```powershell
node scripts/build-web.mjs
```

The ignored `build/channel-web/` directory contains the HTML, styles, JavaScript,
both WASM binaries, `asset-integrity.json` and the `index.external.html` server
template. The [Rust service](../server/README.md#run) can serve this directory directly.
A separate web host must serve `index.html` for `/`, keep `index.external.html`
unexposed, route the existing `/channel` WebSocket to the domain service on the
same origin, and serve WASM as `application/wasm`.
Node, Vite and the WASM tools are build dependencies; the deployed App or Server
needs no Node runtime or source-file routes.

`pkg/` and Cargo `target/` are generated and ignored. The finite check owns its
loopback server and isolated browser session, then closes both. Evidence stays under
`build/channel-browser-check/`. It checks that a fresh participant can
list saved rooms before the writer downloads and that room creation loads it.
The WASM and IndexedDB checks also cover reopening a room, original nonce
confirmation, abort after insert success and pagination.
Browser-hosted rooms deliver files through their base paths; no file bytes go to
the domain. This adapter does not provide a second room UI or file service.
