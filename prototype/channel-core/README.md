# Shared channel core

`piik-channel-core` owns the prototype's domain authority, room rules, wire types,
room conversation, routes and file/watch byte delivery. Browser/WASM, Native and Server
depend on this library; it does not depend on those adapters.
The default build has no I/O dependencies. The optional `sqlite` feature supplies
the existing storage and `StoredRoomHost` adapter.

`NewRoom` supplies defaults for a new room. The lower-level `create_room`
command registers a complete `RoomSummary`; its caller supplies the room policy.

From the repository root:

```powershell
cargo test --locked --manifest-path prototype/channel-core/Cargo.toml
cargo test --locked --manifest-path prototype/channel-core/Cargo.toml --features sqlite
```

The [Server](../channel-server/README.md), [Native participant](../channel-native/README.md)
and [Browser adapter](../channel-browser/README.md) own their startup and I/O checks.
